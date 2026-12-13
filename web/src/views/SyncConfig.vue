<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { NInput, NInputNumber, NSelect, NSpin, NSwitch } from 'naive-ui';
import { appConfig, appConfigReset, appConfigSave } from '../api.js';
import { askConfirm } from '../confirm.js';

/**
 * 同步与维护页：改 config.json 文件组里的运行参数。
 *
 * 范围：同步周期 / 池自动维护 / 模型清理 / 账本与归档 / 外部并发闸。
 * （日志保留那 7 项属路由配置，在「运行参数」页的「日志与诊断」组里改。）
 * 这些参数原来只能改 config.json 后重启，现在存库、保存即生效；标「需重启」的要重启服务。
 *
 * 交互口径：
 *   · 失焦 / 切换即保存（PUT 单项），不设整页保存按钮；
 *   · 每行右侧固定显示保存态：保存中转圈 / 已保存短暂绿字；
 *   · 保存失败把后端原话显示在该行说明下面（红字），不弹 toast；
 *   · 改过的项显示「↺ 恢复默认」，恢复前先过全站统一确认；
 *   · 后端标 sensitive 的项只显示掩码，不可编辑。
 */

const groups = ref([]);
const items = ref([]);
const loading = ref(false);
const loaded = ref(false);
const loadError = ref('');

/** 每项的编辑草稿：数字是 number，布尔是 boolean，文本类（time / string / list / json）是字符串 */
const drafts = reactive({});
/** 每项的保存态 / 行错误 / 排队标记（保存中又改了值就记一笔，保存完再补一次） */
const savingKeys = reactive({});
const savedKeys = reactive({});
const rowErrors = reactive({});
const pendingKeys = reactive({});
/** 「已保存」绿字的收尾定时器，卸载时清掉 */
const savedTimers = {};

const itemCount = computed(() => items.value.length);

/**
 * 按后端给的 groups 顺序拼卡片；items 里出现未登记的组名时补在末尾，不丢项。
 */
const groupCards = computed(() => {
    const order = Array.isArray(groups.value) ? [...groups.value] : [];
    const bucket = new Map();
    for (const name of order) {
        bucket.set(name, []);
    }
    for (const item of items.value) {
        let name = item.group;
        if (name === null || name === undefined || name === '') {
            // 后端没给组名（理论不会有）：兜到「其它」，不丢项
            name = '其它';
        }
        if (!bucket.has(name)) {
            bucket.set(name, []);
            order.push(name);
        }
        bucket.get(name).push(item);
    }
    const cards = [];
    for (const name of order) {
        const list = bucket.get(name) ?? [];
        if (list.length === 0) {
            continue;
        }
        cards.push({ name, items: list });
    }
    return cards;
});

/**
 * 把后端值转成控件里的文本（time / string / list / json 用）。
 * list 显示成逗号分隔；json 显示成缩进过的字符串。
 */
function textOf(item, value) {
    if (item.type === 'list') {
        if (Array.isArray(value)) {
            return value.join(', ');
        }
        if (value === null || value === undefined) {
            return '';
        }
        return String(value);
    }
    if (item.type === 'json') {
        if (value === null || value === undefined) {
            return '';
        }
        if (typeof value === 'string') {
            return value;
        }
        try {
            return JSON.stringify(value, null, 2);
        } catch {
            return '';
        }
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 把后端值转成控件里的草稿值：数字控件要 number，开关要 boolean，其余给字符串。
 */
function draftOf(item, value) {
    if (item.type === 'int' || item.type === 'float') {
        const num = Number(value);
        if (Number.isFinite(num)) {
            return num;
        }
        return null;
    }
    if (item.type === 'bool') {
        return value === true;
    }
    return textOf(item, value);
}

/** 确认框 / 徽标悬停里显示的人话值：布尔翻成开 / 关，空值写「（空）」 */
function fmtDisplay(item, value) {
    if (item.type === 'bool') {
        if (value === true) {
            return '开';
        }
        return '关';
    }
    if (item.type === 'list') {
        if (Array.isArray(value) && value.length > 0) {
            return value.join(', ');
        }
        return '（空）';
    }
    if (item.type === 'json') {
        if (value === null || value === undefined || value === '') {
            return '（空）';
        }
        if (typeof value === 'string') {
            return value;
        }
        try {
            return JSON.stringify(value);
        } catch {
            return '（空）';
        }
    }
    if (value === null || value === undefined || value === '') {
        return '（空）';
    }
    return String(value);
}

/** 逗号分隔文本 → 字符串数组（中英文逗号都认，去空、去重） */
function parseList(text) {
    const parts = String(text ?? '')
        .split(/[,，]/)
        .map(part => part.trim())
        .filter(Boolean);
    return [...new Set(parts)];
}

/**
 * 当前草稿 → 要提交给后端的值。
 * 返回 { ok, value } 或 { ok: false, message }；校验不通过就不发请求。
 */
function valueOfDraft(item) {
    const raw = drafts[item.key];
    if (item.type === 'int') {
        if (raw === null || raw === undefined || raw === '') {
            return { ok: false, message: '不能为空，请填整数' };
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
            return { ok: false, message: '要填数字' };
        }
        return { ok: true, value: Math.round(num) };
    }
    if (item.type === 'float') {
        if (raw === null || raw === undefined || raw === '') {
            return { ok: false, message: '不能为空，请填数字' };
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
            return { ok: false, message: '要填数字' };
        }
        return { ok: true, value: num };
    }
    if (item.type === 'bool') {
        return { ok: true, value: raw === true };
    }
    if (item.type === 'list') {
        return { ok: true, value: parseList(raw) };
    }
    if (item.type === 'json') {
        try {
            return { ok: true, value: JSON.parse(String(raw ?? 'null')) };
        } catch {
            return { ok: false, message: 'JSON 格式不对，检查括号与引号' };
        }
    }
    if (item.type === 'time') {
        const text = String(raw ?? '').trim();
        if (text !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) {
            return { ok: false, message: '时刻要写成 HH:MM（24 小时制，如 04:10）' };
        }
        return { ok: true, value: text };
    }
    return { ok: true, value: String(raw ?? '') };
}

/** 值比较：数组 / 对象 / 基本类型统一按 JSON 串比，避免数字 5 与字符串 '5' 误判相等 */
function sameValue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/** 后端 options 是 [[value, label], ...]，转成 naive-ui 的 { label, value } */
function selectOptions(item) {
    const raw = Array.isArray(item.options) ? item.options : [];
    return raw.map(option => {
        if (Array.isArray(option)) {
            return { label: String(option[1] ?? option[0]), value: option[0] };
        }
        if (option && typeof option === 'object') {
            return { label: String(option.label ?? option.value), value: option.value };
        }
        return { label: String(option), value: option };
    });
}

/** 数字控件的上下界：后端只给有意义的值，别的返回 undefined 让 naive 不设限 */
function boundOf(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    return undefined;
}

/** 数字控件的步长：整数按 1，浮点按 0.1 */
function stepOf(item) {
    if (item.type === 'float') {
        return 0.1;
    }
    return 1;
}

/** 行上的徽标：需重启 / 下一轮生效 / 已改 / 高危；同一条可挂多个 */
function badgesOf(item) {
    const badges = [];
    if (item.applyMode === 'restart') {
        badges.push({ key: 'restart', text: '需重启', cls: 'restart', title: '改完要重启服务才生效' });
    } else if (item.applyMode === 'next-run') {
        badges.push({ key: 'next-run', text: '下一轮生效', cls: 'next-run', title: '下一轮定时任务跑到时生效' });
    }
    if (item.overridden) {
        badges.push({
            key: 'overridden',
            text: '已改',
            cls: 'overridden',
            title: `默认值：${fmtDisplay(item, item.default)}`
        });
    }
    if (item.risk === 'high') {
        badges.push({ key: 'risk', text: '高危', cls: 'risk', title: '改错会直接影响线上选路 / 同步，确认后再改' });
    }
    return badges;
}

/** 初始化一行：草稿取当前生效值，清掉上一轮的保存态与行错误 */
function applyItem(item) {
    drafts[item.key] = draftOf(item, item.value);
    savingKeys[item.key] = false;
    savedKeys[item.key] = false;
    rowErrors[item.key] = '';
    pendingKeys[item.key] = false;
}

/** 「已保存」绿字亮 1.6 秒自动收掉 */
function flashSaved(key) {
    savedKeys[key] = true;
    if (savedTimers[key]) {
        clearTimeout(savedTimers[key]);
    }
    savedTimers[key] = setTimeout(() => {
        savedKeys[key] = false;
        delete savedTimers[key];
    }, 1600);
}

/** 拉全量配置：组顺序照后端，items 顺序也照后端 */
async function load() {
    loading.value = true;
    loadError.value = '';
    try {
        const data = await appConfig();
        const nextGroups = Array.isArray(data?.groups) ? data.groups : [];
        const nextItems = Array.isArray(data?.items) ? data.items : [];
        groups.value = nextGroups;
        items.value = nextItems;
        for (const item of nextItems) {
            applyItem(item);
        }
        loaded.value = true;
    } catch (e) {
        loadError.value = e?.message ?? String(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 保存一行：值没变就不写；保存中来新改动排一次队，保存完补发。
 * 成功后用后端回的值刷新当前值，并按「是否等于默认值」重算「已改」徽标。
 */
async function saveItem(item, nextValue) {
    if (item.sensitive) {
        return;
    }
    if (nextValue !== undefined) {
        drafts[item.key] = nextValue;
    }
    const parsed = valueOfDraft(item);
    if (!parsed.ok) {
        rowErrors[item.key] = parsed.message;
        return;
    }
    if (sameValue(parsed.value, item.value)) {
        rowErrors[item.key] = '';
        return;
    }
    if (savingKeys[item.key]) {
        pendingKeys[item.key] = true;
        return;
    }
    const key = item.key;
    const snapshot = drafts[key];
    savingKeys[key] = true;
    rowErrors[key] = '';
    try {
        const res = await appConfigSave(key, parsed.value);
        if (res && res.ok === false) {
            throw new Error(res.message || '后端拒绝了这个值');
        }
        if (res && Object.prototype.hasOwnProperty.call(res, 'value')) {
            item.value = res.value;
        } else {
            item.value = parsed.value;
        }
        // 保存成功 = 库里有了这项目的覆盖值，所以「已改」标亮起来（与值是否等于默认无关）
        item.overridden = true;
        // 保存期间用户又改了：保留新输入，不拿回包覆盖它
        if (sameValue(drafts[key], snapshot)) {
            drafts[key] = draftOf(item, item.value);
        }
        flashSaved(key);
    } catch (e) {
        rowErrors[key] = e?.message ?? String(e);
    } finally {
        savingKeys[key] = false;
        if (pendingKeys[key]) {
            pendingKeys[key] = false;
            saveItem(item);
        }
    }
}

/** 开关 / 下拉切换：先落草稿再保存（v-model 已落过也没关系，重复赋值同值） */
function onToggle(item, value) {
    drafts[item.key] = value;
    saveItem(item);
}

/**
 * 恢复默认：先问一句，确认后 POST reset，成功后清掉「已改」徽标。
 *
 * 回包的 value 是后端重读配置后的真实生效值（config.json 里配过就回文件值），
 * 直接回填即可，不再多拉一次全量。
 */
async function resetItem(item) {
    if (item.sensitive) {
        return;
    }
    const ok = await askConfirm({
        title: `把「${item.label}」恢复默认？`,
        text: `当前值 ${fmtDisplay(item, item.value)} → 默认值 ${fmtDisplay(item, item.default)}`,
        tone: 'danger',
        okText: '恢复默认'
    });
    if (!ok) {
        return;
    }
    const key = item.key;
    savingKeys[key] = true;
    rowErrors[key] = '';
    try {
        const res = await appConfigReset(key);
        if (res && res.ok === false) {
            throw new Error(res.message || '后端拒绝了这个操作');
        }
        if (res && Object.prototype.hasOwnProperty.call(res, 'value')) {
            item.value = res.value;
        } else {
            item.value = item.default;
        }
        item.overridden = false;
        drafts[key] = draftOf(item, item.value);
        flashSaved(key);
    } catch (e) {
        rowErrors[key] = e?.message ?? String(e);
    } finally {
        savingKeys[key] = false;
    }
}

/** 刷新：重新拉全量（保存都是即时的，刷新只用于拿别处改过的值或重试读失败） */
function refresh() {
    if (loading.value) {
        return;
    }
    load();
}

onMounted(load);

onBeforeUnmount(() => {
    for (const key of Object.keys(savedTimers)) {
        clearTimeout(savedTimers[key]);
        delete savedTimers[key];
    }
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel sc-panel">
            <header class="sc-toolbar">
                <div class="sc-toolbar-text">
                    <div class="sc-toolbar-title">同步与维护 · 同步周期、池自动维护、模型清理、账本归档、并发闸</div>
                    <p class="sc-toolbar-desc">
                        这些参数原来只能改 config.json 重启，现在保存即生效（标「需重启」的除外）。
                    </p>
                </div>
                <div class="sc-toolbar-actions">
                    <span class="sc-toolbar-count">{{ itemCount }} 项</span>
                    <button class="btn small" :disabled="loading" @click="refresh">
                        {{ loading ? '刷新中…' : '刷新' }}
                    </button>
                </div>
            </header>

            <div v-if="loadError" class="sc-banner" role="alert">
                <span>读取配置失败：{{ loadError }}</span>
                <button class="btn small" :disabled="loading" @click="refresh">重试</button>
            </div>

            <div v-if="loading && !loaded" class="sc-loading">
                <n-spin size="small" />
                <span>正在读取配置…</span>
            </div>

            <div v-else-if="items.length === 0" class="sc-empty">
                没有读到可改的配置项；点右上角「刷新」重试。
            </div>

            <div v-else class="sc-grid">
                <section v-for="group in groupCards" :key="group.name" class="sc-group">
                    <header class="sc-group-head">
                        <span class="sc-group-title">{{ group.name }}</span>
                        <span class="sc-pill">{{ group.items.length }} 项</span>
                    </header>
                    <div class="sc-list">
                        <div v-for="item in group.items" :key="item.key" class="sc-row">
                            <div class="sc-text">
                                <div class="sc-title-line">
                                    <span class="sc-label">{{ item.label }}</span>
                                    <span
                                        v-for="badge in badgesOf(item)"
                                        :key="badge.key"
                                        class="sc-badge"
                                        :class="badge.cls"
                                        :title="badge.title"
                                    >{{ badge.text }}</span>
                                </div>
                                <span class="sc-key">{{ item.key }}</span>
                                <span class="sc-desc">{{ item.desc }}</span>
                                <span v-if="rowErrors[item.key]" class="sc-row-error" role="alert">{{ rowErrors[item.key] }}</span>
                            </div>
                            <div class="sc-control">
                                <span v-if="item.sensitive" class="sc-secret" title="敏感项只显示掩码，不可编辑、不落库">••••••</span>
                                <template v-else-if="item.type === 'int' || item.type === 'float'">
                                    <n-input-number
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        class="sc-input-num"
                                        :min="boundOf(item.min)"
                                        :max="boundOf(item.max)"
                                        :step="stepOf(item)"
                                        @blur="saveItem(item)"
                                    />
                                </template>
                                <template v-else-if="item.type === 'bool'">
                                    <n-switch
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        @update:value="onToggle(item, $event)"
                                    />
                                </template>
                                <template v-else-if="item.type === 'time'">
                                    <n-input
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        class="sc-input-time"
                                        placeholder="HH:MM"
                                        @blur="saveItem(item)"
                                        @keyup.enter="saveItem(item)"
                                    />
                                </template>
                                <template v-else-if="item.type === 'select'">
                                    <n-select
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        class="sc-input-select"
                                        :options="selectOptions(item)"
                                        @update:value="onToggle(item, $event)"
                                    />
                                </template>
                                <template v-else-if="item.type === 'list'">
                                    <n-input
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        class="sc-input-text"
                                        placeholder="逗号分隔"
                                        @blur="saveItem(item)"
                                        @keyup.enter="saveItem(item)"
                                    />
                                </template>
                                <template v-else-if="item.type === 'json'">
                                    <n-input
                                        v-model:value="drafts[item.key]"
                                        type="textarea"
                                        size="small"
                                        class="sc-input-json"
                                        :autosize="{ minRows: 2, maxRows: 6 }"
                                        placeholder="JSON"
                                        @blur="saveItem(item)"
                                    />
                                </template>
                                <template v-else>
                                    <n-input
                                        v-model:value="drafts[item.key]"
                                        size="small"
                                        class="sc-input-text"
                                        @blur="saveItem(item)"
                                        @keyup.enter="saveItem(item)"
                                    />
                                </template>
                                <div class="sc-control-foot">
                                    <span v-if="savingKeys[item.key]" class="sc-saving">
                                        <n-spin :size="12" />
                                        <span>保存中…</span>
                                    </span>
                                    <span v-else-if="savedKeys[item.key]" class="sc-saved">已保存</span>
                                    <button
                                        v-if="item.overridden && !item.sensitive"
                                        class="sc-reset"
                                        :disabled="savingKeys[item.key]"
                                        title="删掉这项目的覆盖值，回到出厂默认"
                                        @click="resetItem(item)"
                                    >↺ 恢复默认</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 同步与维护页：分组卡片 + 右对齐控件 + 行内保存态 ─────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改保存逻辑。 */

.sc-panel {
    min-width: 0;
}

.sc-toolbar {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 12px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.sc-toolbar-text {
    flex: 1;
    min-width: 0;
}

.sc-toolbar-title {
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
    line-height: 1.4;
}

.sc-toolbar-desc {
    margin: 3px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.sc-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
}

.sc-toolbar-count {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 读取失败横幅：软底细边 + 左侧色条，与运行参数页的提示同一口径 */
.sc-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin: 10px 14px 0;
    padding: 8px 12px;
    border: 1px solid #f3c6c6;
    border-radius: 9px;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    font-size: 12px;
    line-height: 1.5;
    box-shadow: inset 3px 0 0 rgba(220, 38, 38, 0.32);
}

.sc-loading,
.sc-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 28px 14px;
    color: var(--muted);
    font-size: 12px;
}

/* 分组卡片：两列瀑布流，组顺序按后端 groups */
.sc-grid {
    column-count: 2;
    column-gap: 12px;
    padding: 12px 14px;
}

.sc-group {
    display: block;
    width: 100%;
    margin-bottom: 12px;
    break-inside: avoid;
    page-break-inside: avoid;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.sc-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.sc-group-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.sc-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.sc-list {
    display: flex;
    flex-direction: column;
}

/* 参数行：标签 / 说明在左，控件与保存态在右；悬停只换底色，不做位移缩放 */
.sc-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 14px;
    padding: 10px 14px;
    border-top: 1px solid #f2f4f7;
    transition: background 0.15s;
}

.sc-row:hover {
    background: #f6f8fd;
}

.sc-row:first-child {
    border-top: none;
}

.sc-text {
    flex: 1;
    min-width: 0;
}

.sc-title-line {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.sc-label {
    color: var(--text-soft);
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.4;
}

.sc-key {
    display: block;
    margin-top: 1px;
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 10.5px;
    line-height: 1.3;
    word-break: break-all;
}

.sc-desc {
    display: block;
    margin-top: 2px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.55;
}

.sc-row-error {
    display: block;
    margin-top: 4px;
    color: #dc2626;
    font-size: 11.5px;
    line-height: 1.5;
}

.sc-control {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 3px;
    flex: 0 0 auto;
    max-width: 240px;
}

.sc-input-num {
    width: 140px;
}

.sc-input-time {
    width: 96px;
}

.sc-input-select {
    width: 190px;
}

.sc-input-text,
.sc-input-json {
    width: 220px;
}

.sc-secret {
    display: inline-flex;
    align-items: center;
    height: 28px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-xs);
    background: #f8fafc;
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 12px;
    letter-spacing: 1px;
}

/* 保存态与恢复默认并排；min-height 固定，出不出提示行都不跳 */
.sc-control-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    min-height: 18px;
}

.sc-saving {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.sc-saved {
    color: var(--ok);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
}

.sc-reset {
    padding: 0;
    border: none;
    background: none;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
    cursor: pointer;
    white-space: nowrap;
    transition: color 0.15s;
}

.sc-reset:hover:not(:disabled) {
    color: var(--brand);
    text-decoration: underline;
}

.sc-reset:disabled {
    opacity: 0.5;
    cursor: default;
}

/* 行内徽标：需重启（黄）/ 下一轮生效（蓝）/ 已改（灰）/ 高危（红） */
.sc-badge {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: 99px;
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    cursor: default;
}

.sc-badge.restart {
    border-color: #f5ddb0;
    background: #fff8e6;
    color: #b45309;
}

.sc-badge.next-run {
    border-color: #bfdbfe;
    background: #eff6ff;
    color: #1d4ed8;
}

.sc-badge.overridden {
    border-color: #e5e7eb;
    background: #f3f4f6;
    color: #6b7280;
}

.sc-badge.risk {
    border-color: #fecaca;
    background: #fef2f2;
    color: #b91c1c;
}

@media (max-width: 1180px) {
    .sc-grid {
        column-count: 1;
    }
}
</style>
