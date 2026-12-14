<script setup>
import { computed, onMounted, ref } from 'vue';
import { NCheckbox, NInput, NInputNumber, NSelect } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fetchCatalog, updatePoolModel, fetchAiLeaderboard } from '../api.js';
import { askConfirm } from '../confirm.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import AccessChip from '../components/AccessChip.vue';
import { ensureChannelMeta, providerLabel, isFallbackProvider } from '../composables/useChannelMeta.js';
import { resolveModelGroup, normalizeModelId } from '../../../shared/modelMeta.js';

/**
 * 模型评估页（两种模式共用同一套加载 / 草稿 / 保存逻辑）：
 *   - mode = score（排行榜补录）：家族卡头显示权威参考 / 自定义分 / 模型评分，配批量改分与无主分清理；
 *   - mode = alias（归类）：只显示各家族成员表，逐条改归属 / 取消归类 / 移出死成员，配冗余映射清理。
 *
 * 模型评分配置：给池成员模型定分，调度器按模型评分挑模型。
 * 主表 = 模型家族行（池成员按归类映射 / 知识库条目归家族，-max 等变体并入各自家族），按模型评分排序；
 * 每行可展开，成员（渠道 × 模型）逐条列出就地归类：来源三种——已配（精确渠道条）/ 通配（*|模型条，管所有渠道）/
 * 默认（没配映射，知识库认得出就并入家族行，认不出按归一 id 独立成行）；「改归属」就地下拉，勾「应用到全部渠道」写成通配条
 * （命中顺序：精确条 > 通配条 > 内置猜法）；独立行（行键不是知识库条目键）行名直接显示行键，防与家族行重名；
 * 冗余条 = 删掉也不改变任何成员归属的映射，标灰、右上「清理冗余」弹窗确认后清；
 * 指向不在池里的渠道 × 模型的映射单独列「失效映射」区，不隐形；
 * 死成员（目录无此模型 / 已停用）行内「移出池」——直写网关池组并清掉单号通道，活成员不动（增删走「模型档位」页；
 * 后台「路由组」任务也会把连续缺席的成员自动摘除（目录查无与已停用都算），这里的手动移出可抢先处理）。
 * 归类映射（modelAliases）= 架构师断言，优先于知识库默认识别；
 * 权威参考分 = AIHOT 榜单的「编程分」（只读，榜单每天 12:00 同步；没收录的模型回退知识库 DeepSWE 分）；
 * 自定义分 = 架构师手填（0–100，留空 = 用权威参考分）。模型评分 = 自定义 ?? 权威 ?? 无；
 * 没模型评分的归「其他」组，调度按最小够用兜底。保存写 routing 配置的 modelCapability / modelAliases 字段（落库热生效）。
 *
 * 跨接入（2026-12-08）：池成员来自全部接入（fetchCatalog().pools）。展示按复合键（接入id::渠道id）区分，
 * 但归类映射 modelAliases 的键与知识库口径一律用**裸渠道 id** —— 知识库与配置跨接入共享，
 * 复合键写进配置不会报错但静默失效，还会被后端「失效归类清理」当垃圾删掉。
 * 「移出池」只对 Agent2API 的成员可点：别的接入的池成员由它自己管理，写网关会报「池组不存在」。
 */
const props = defineProps({
    // 页面模式：score = 排行榜补录；alias = 归类
    mode: {
        type: String,
        default: 'score'
    }
});

/** 是否归类模式：模板据此决定显示分数区还是成员表。 */
const isAliasMode = computed(() => props.mode === 'alias');

const plan = ref({ pools: [] });
const loadingPlan = ref(false);
const keyword = ref('');

const {
    routing,
    saving,
    error,
    savedAt,
    dirtyCount,
    refresh,
    reset,
    save
} = useRoutingConfig({
    pick(current) {
        return {
            modelCapability: cleanScores(current.modelCapability),
            modelAliases: cleanAliases(current.modelAliases)
        };
    },
    diff(current, originalRouting) {
        return diffOf(current.modelCapability, originalRouting.modelCapability)
            + diffOf(current.modelAliases, originalRouting.modelAliases);
    }
});

/** 两个键值映射的差异数：键并集里值变了的条数（模型评分 / 归类共用）。 */
function diffOf(left, right) {
    const l = left ?? {};
    const r = right ?? {};
    const keys = new Set([...Object.keys(l), ...Object.keys(r)]);
    let count = 0;
    for (const key of keys) {
        if (l[key] !== r[key]) {
            count += 1;
        }
    }
    return count;
}

/** 只留合法模型评分（后端还会再校验一遍，这里先挡一道脏值）。 */
function cleanScores(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const score = Number(value);
        if (key.trim() && Number.isFinite(score) && score >= 0 && score <= 100) {
            result[key.trim()] = score;
        }
    }
    return result;
}

/** 只留合法归类映射：键 = 渠道|归一化模型 id（渠道写 * = 通配全部渠道），值 = 归属行键；空键值丢弃。 */
function cleanAliases(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        const separator = key.indexOf('|');
        if (separator <= 0) {
            continue;
        }
        const provider = key.slice(0, separator).trim().toLowerCase();
        const model = normalizeModelId(key.slice(separator + 1));
        const target = normalizeModelId(value);
        if (provider && model && target) {
            result[`${provider}|${model}`] = target;
        }
    }
    return result;
}

/** 归类映射草稿（已归一化）：页面所有判定都吃这一份。 */
const aliasMap = computed(() => cleanAliases(routing.value.modelAliases));

/**
 * AIHOT 榜单：权威参考分改用它的「编程分」。
 * key = 归一化模型名（去掉空格 / 连字符 / 点），值 = 编程分；缺测的模型不进 map。
 */
const aihotCoding = ref(new Map());
const aihotMeta = ref({ updatedText: '', fetchedAt: 0 });

/** 模型名归一化：两边命名格式不同（DeepSeek-V4.1-Flash-1017 ↔ DeepSeek V4.1 Flash 1017），去掉非字母数字后比对。 */
function nameKey(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 家族行的 AIHOT 编程分：先按知识库版本名匹配，再按成员模型 id 匹配；没有返回 null。 */
function aihotCodingOf(row) {
    const map = aihotCoding.value;
    if (map.size === 0) {
        return null;
    }
    for (const candidate of [row.version, row.sample, row.key]) {
        const key = nameKey(candidate);
        if (key && map.has(key)) {
            return map.get(key);
        }
    }
    return null;
}

/** 拉 AIHOT 榜单建索引；失败保持空表（权威参考回退知识库分）。 */
async function loadAihot() {
    try {
        const payload = await fetchAiLeaderboard();
        const map = new Map();
        for (const item of payload?.rows ?? []) {
            if (item.coding === null || item.coding === undefined) {
                continue;
            }
            map.set(nameKey(item.model), item.coding);
        }
        aihotCoding.value = map;
        aihotMeta.value = {
            updatedText: payload?.updatedText ?? '',
            fetchedAt: payload?.fetchedAt ?? 0
        };
    } catch {
        // 榜单读不到：保持空表，reference 回退知识库 bench
    }
}

/**
 * 成员的裸渠道 id：目录行自带 channelId；缺了回落复合键剥前缀（旧后端兼容）。
 * 归类映射 / 知识库 / 池删除接口一律认这个值，不认复合键。
 */
function memberChannelId(member) {
    const channelId = String(member?.channelId ?? '').trim();
    if (channelId) {
        return channelId;
    }
    const text = String(member?.provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(index + 2);
    }
    return text;
}

/** 成员所属接入 id：目录行自带 accessId；缺了回落复合键前缀，裸键一律算 Agent2API。 */
function memberAccessId(member) {
    const accessId = String(member?.accessId ?? '').trim();
    if (accessId) {
        return accessId;
    }
    const text = String(member?.provider ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(0, index);
    }
    return 'agent2api';
}

/**
 * 池的裸池 id：写网关（updatePoolModel 的 poolId）只认这个。
 * 新后端直接给 poolKey；旧后端没有时从复合池键 id 剥接入前缀（绝不把「接入id::池id」传给网关）。
 */
function poolKeyOf(pool) {
    const poolKey = String(pool?.poolKey ?? '').trim();
    if (poolKey) {
        return poolKey;
    }
    const text = String(pool?.id ?? '');
    const index = text.indexOf('::');
    if (index > 0) {
        return text.slice(index + 2);
    }
    return text;
}

/** 池成员摊平：pools[].members[] 一层结构，行归组 / 失效判定 / 冗余判定 / 删成员共用（带池键）。 */
const poolMembers = computed(() => {
    const out = [];
    for (const pool of plan.value.pools ?? []) {
        for (const member of pool.members ?? []) {
            out.push({
                ...member,
                // 写网关只认裸池 id（见 poolKeyOf）；复合池键只做展示 / 区分
                poolId: poolKeyOf(pool),
                accessId: memberAccessId(member),
                channelId: memberChannelId(member)
            });
        }
    }
    return out;
});

/**
 * 裸渠道 id → 出现过的接入 id 集合：同名渠道在多家接入都有成员时，
 * 它们指向同一份归类 / 评分配置，成员行上要标一句「共用配置」（口径甲）。
 */
const channelAccesses = computed(() => {
    const map = new Map();
    for (const member of poolMembers.value) {
        if (!map.has(member.channelId)) {
            map.set(member.channelId, new Set());
        }
        map.get(member.channelId).add(member.accessId);
    }
    return map;
});

/**
 * 冗余判定：把这条映射从草稿里删掉（其余原样），受影响成员的归属（行键 + 知识库条目）全部不变 = 冗余。
 * 受影响成员：精确条 = 池里这一个渠道 × 模型；通配条 = 池里所有没配精确条的同模型成员。
 * 池里找不到受影响成员（失效条）不判冗余，走「失效映射」区单独展示。
 * 映射键是裸渠道 id（知识库与配置跨接入共享），比较一律用 member.channelId。
 */
function aliasRedundant(map, key) {
    const separator = key.indexOf('|');
    const provider = key.slice(0, separator);
    const model = key.slice(separator + 1);
    const affected = [];
    if (provider === '*') {
        for (const member of poolMembers.value) {
            if (normalizeModelId(member.model) !== model) {
                continue;
            }
            const p = String(member.channelId ?? '').trim().toLowerCase();
            // 精确条优先于通配条：有精确条的成员不受这条通配影响
            if (Object.prototype.hasOwnProperty.call(map, `${p}|${model}`)) {
                continue;
            }
            affected.push(member);
        }
    } else {
        const member = poolMembers.value.find(m => String(m.channelId ?? '').trim().toLowerCase() === provider
            && normalizeModelId(m.model) === model);
        if (member) {
            affected.push(member);
        }
    }
    if (affected.length === 0) {
        return false;
    }
    const without = { ...map };
    delete without[key];
    for (const member of affected) {
        const channelId = String(member.channelId ?? '').trim().toLowerCase();
        const withAlias = resolveModelGroup(channelId, member.model, map);
        const withoutAlias = resolveModelGroup(channelId, member.model, without);
        if (withAlias.key !== withoutAlias.key
            || (withAlias.meta?.key ?? null) !== (withoutAlias.meta?.key ?? null)) {
            return false;
        }
    }
    return true;
}

/** 单个池成员的归类详情：来源（已配 / 通配 / 内置）、归属行、是否冗余、是否跨接入共用配置。 */
function memberInfo(member, map) {
    // 归类键 / 知识库查询一律用裸渠道 id；provider 只做展示（复合键）
    const channelId = String(member.channelId ?? '').trim().toLowerCase();
    const model = normalizeModelId(member.model);
    const exactKey = `${channelId}|${model}`;
    const wildKey = `*|${model}`;
    let source = 'built-in';
    let aliasKey = null;
    if (Object.prototype.hasOwnProperty.call(map, exactKey)) {
        source = 'exact';
        aliasKey = exactKey;
    } else if (Object.prototype.hasOwnProperty.call(map, wildKey)) {
        source = 'wild';
        aliasKey = wildKey;
    }
    const resolved = resolveModelGroup(channelId, member.model, map);
    const accesses = channelAccesses.value.get(member.channelId);
    // 同名渠道在多家接入都有成员：这一条与别家共用同一份归类 / 评分配置
    const sharedAccesses = accesses && accesses.size > 1
        ? [...accesses].filter(accessId => accessId !== member.accessId)
        : [];
    return {
        provider: member.provider,
        channelId: member.channelId,
        accessId: member.accessId,
        model: member.model,
        poolId: member.poolId ?? '',
        state: member.catalogState ?? 'ok',
        source,
        redundant: aliasKey ? aliasRedundant(map, aliasKey) : false,
        rowKey: resolved.key,
        meta: resolved.meta,
        sharedAccesses
    };
}

/**
 * 模型家族行：成员先过归类映射（架构师断言优先），没映射的按知识库条目归组；
 * 行键 = 调度器实际用的归属键（resolveModelGroup 的 key，模型评分按它查找），
 * 每行带成员明细与来源统计（已配 / 通配 / 冗余）。
 */
const rows = computed(() => {
    const map = aliasMap.value;
    const map2 = new Map();
    for (const member of poolMembers.value) {
        const info = memberInfo(member, map);
        if (!info.rowKey) {
            continue;
        }
        if (!map2.has(info.rowKey)) {
            map2.set(info.rowKey, {
                key: info.rowKey,
                // 独立行：行键不是知识库条目键（例如未配归类的归一 id 行），行名改用行键防和家族行重名
                independent: info.meta ? info.meta.key !== info.rowKey : true,
                version: info.meta?.version ?? '',
                vendor: info.meta?.vendor ?? '',
                bench: info.meta?.bench ?? null,
                sample: member.model,
                members: [],
                usableCount: 0,
                exactCount: 0,
                wildCount: 0,
                redundantCount: 0
            });
        }
        const row = map2.get(info.rowKey);
        row.members.push(info);
        if (info.state === 'ok') {
            row.usableCount += 1;
        }
        if (info.source === 'exact') {
            row.exactCount += 1;
        } else if (info.source === 'wild') {
            row.wildCount += 1;
        }
        if (info.redundant) {
            row.redundantCount += 1;
        }
    }
    return [...map2.values()]
        .map(row => {
            const custom = customOf(row.key);
            // 权威参考分：AIHOT 编程分优先；榜单没收录才回退知识库 DeepSWE
            const aihot = aihotCodingOf(row);
            const benchScore = row.bench && Number.isFinite(Number(row.bench.score)) ? Number(row.bench.score) : null;
            const reference = aihot !== null ? aihot : benchScore;
            // 来源标记：aihot / bench / none；文案与悬停据此说明分数从哪来
            const referenceSource = aihot !== null ? 'aihot' : (benchScore !== null ? 'bench' : 'none');
            const effective = custom ?? reference;
            return { ...row, custom, reference, referenceSource, effective, explicitCount: row.exactCount + row.wildCount };
        })
        .sort((l, r) => {
            const left = l.effective ?? -1;
            const right = r.effective ?? -1;
            if (left !== right) {
                return right - left;
            }
            return l.key.localeCompare(r.key);
        });
});

/** 当前自定义分：没配返回 undefined（输入框显示空）。 */
function customOf(key) {
    const value = routing.value.modelCapability?.[key];
    return Number.isFinite(Number(value)) ? Number(value) : undefined;
}

/** 改自定义分：非法 / 清空 = 删除配置项（回到权威参考分或「其他」组）。 */
function setScore(row, value) {
    if (!routing.value.modelCapability || typeof routing.value.modelCapability !== 'object') {
        routing.value.modelCapability = {};
    }
    // 清空（n-input-number 清空给 null）与 0 分是两回事：
    // Number(null) === 0，直接 Number 会把「清空」写成 0 分，模型被悄悄压到「其他组」。
    // 这里先判空：null / undefined / 空串一律按删除处理。
    if (value === null || value === undefined || value === '') {
        delete routing.value.modelCapability[row.key];
        return;
    }
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
        routing.value.modelCapability[row.key] = num;
    } else {
        delete routing.value.modelCapability[row.key];
    }
}

/** 「×」悬停文案：写清删掉后这一行按什么算，别让人猜。 */
function scoreDelTitle(row) {
    if (row.reference) {
        return `删掉自定义分 ${row.custom}，这一行回到权威参考分 ${row.reference}`;
    }
    return '删掉自定义分后没有模型评分，调度按最小够用兜底（进「其他」组）';
}

/** 删一条自定义分（草稿层删键；未保存可「还原」撤销）。 */
function delScore(row) {
    if (routing.value.modelCapability && typeof routing.value.modelCapability === 'object') {
        delete routing.value.modelCapability[row.key];
    }
}

/** 权威参考分文案：AIHOT 编程分优先，回退知识库分时标明口径，没分如实写无。 */
function referenceText(row) {
    if (row.reference === null || row.reference === undefined) {
        return '无权威分';
    }
    if (row.referenceSource === 'aihot') {
        return `${row.reference}（AIHOT 编程）`;
    }
    return `${row.reference}${row.bench?.unit ?? ''}（${row.bench?.metric ?? 'DeepSWE'}）`;
}

/** 权威参考分悬停：来源 + 更新时间 + 口径提醒；回退时说明为什么。 */
function referenceTitle(row) {
    if (row.referenceSource === 'aihot') {
        return [
            `AIHOT 编程榜：${row.reference} 分`,
            `榜单更新：${aihotMeta.value.updatedText || '未记录'}`,
            '',
            'AIHOT 评分是第三方实测聚合分，不是正确率；与 DeepSWE 口径不同，跨榜单分数不可直接比较'
        ].join('\n');
    }
    if (row.referenceSource === 'bench') {
        return [
            'AIHOT 榜单未收录这个模型，回退知识库权威参考分',
            `基准：${row.bench.metric}`,
            `来源：${row.bench.source ?? '未记录'}`,
            `采集：${row.bench.checkedAt ?? '未记录'}`
        ].join('\n');
    }
    return 'AIHOT 榜单未收录，知识库也没有可比分数；建议用自定义分裁定';
}

/** 行头悬停：成员清单（渠道 / 模型）。 */
function rowMembersTitle(row) {
    return row.members.map(m => `${m.provider} / ${m.model}`).join('\n');
}

/**
 * 家族卡底色色相：行键哈希摊到色环上，同一家族恒定一色（照渠道卡的 hsl 机制）。
 * 避开黄绿 / 青绿等与状态徽标撞色的区间（150–200），落在蓝紫粉橙这些暖冷中性档。
 */
function rowCardTint(row) {
    let hash = 0;
    const text = String(row.key ?? '');
    for (let index = 0; index < text.length; index += 1) {
        hash = (hash * 31 + text.charCodeAt(index)) % 360;
    }
    const hue = hash < 150 || hash > 200 ? hash : hash + 210;
    return { '--ch-h': String(Math.round(hue)) };
}

/** 家族卡头「已配 / 默认」徽标的悬停：整行级来源一句话讲清。 */
function rowSourceTitle(row) {
    if (row.explicitCount > 0) {
        return `已配：架构师给这一行配了 ${row.explicitCount} 条归类映射（展开成员表逐条可见），映射优先于知识库默认识别`;
    }
    return '默认：这一行没有架构师配置的归类映射，没配映射的成员按知识库识别归到对应家族行 / 认不出才独立成行；点「改归属」可配';
}

/**
 * 成员来源徽标文案：「已配 / 通配」是架构师配的归类映射，「默认」是没配映射时的知识库识别。
 * 知识库按归一化模型 id 认出官方名的成员自动并入家族行，就是没配时的默认归属。
 */
function memberSourceText(info) {
    if (info.source === 'exact') {
        return '已配';
    }
    if (info.source === 'wild') {
        return '通配';
    }
    return '默认';
}

/**
 * 成员来源徽标悬停：讲清这个来源是怎么判出来的，判定依据写进卡片而不是靠猜。
 * 已配 = 架构师给这个渠道 × 模型配了归类映射；通配 = 只配了 *|模型 通配条；
 * 默认 = 没配映射，知识库认得出就按条目并入家族行（识别出官方名 XX），认不出按归一化模型 id 独立成行。
 */
function memberSourceTitle(info) {
    if (info.source === 'exact') {
        return `已配：架构师给「${info.channelId} × ${info.model}」单独配了归类映射（键用裸渠道 id，跨接入共用）→ 归到 ${info.rowKey} 行`;
    }
    if (info.source === 'wild') {
        return `通配：架构师配了 *|${normalizeModelId(info.model)} 一条管所有渠道（此渠道没配精确条，吃这条通配）→ 归到 ${info.rowKey} 行`;
    }
    if (info.meta) {
        return `默认：没配归类映射，知识库按归一化模型 id 识别为「${info.meta.version}」（条目键 ${info.meta.key}）→ 归到 ${info.rowKey} 行；配一条归类映射可覆盖`;
    }
    return `默认：没配归类映射，知识库也没收录这个 id，按归一化模型 id「${info.rowKey}」独立成行（无权威分）；配一条归类映射可并进其他行`;
}

/** 成员来源徽标样式。 */
function memberSourceClass(info) {
    if (info.source === 'exact') {
        return 'cap-badge-exact';
    }
    if (info.source === 'wild') {
        return 'cap-badge-wild';
    }
    return 'cap-badge-builtin';
}

/** 「取消归类」按钮悬停文案：精确条与通配条删掉后的效果不同。 */
function clearTitle(info) {
    if (info.source === 'exact') {
        return '删掉这条归类映射，该渠道该模型回到默认（知识库识别或独立成行）；未保存可「还原」撤销';
    }
    return '删掉这条通配映射，该模型所有没配精确条的渠道回到默认；未保存可「还原」撤销';
}

/** 成员状态文案：死成员（已停用 / 目录无此模型）行内可「删」。 */
function memberStateText(info) {
    if (info.state === 'disabled') {
        return '已停用';
    }
    return '目录无此模型';
}

/* ── 删死成员：直写网关池组，不走本页草稿保存 ─────────── */

/** 正在删的成员键（复合渠道|模型|池）与失败提示。 */
const removing = ref('');
const memberError = ref('');

/** 成员唯一键：复合渠道|模型|池（删除按钮忙碌态用；同名渠道跨接入也能分开）。 */
function memberKey(info) {
    return `${info.provider}|${info.model}|${info.poolId}`;
}

/**
 * 成员是否可「移出池」：只有 Agent2API 的池成员由本页写网关池组；
 * 别的接入的池成员由它自己管理（后端按网关裸 id 匹配，传复合键会报「池组不存在」）。
 */
function canRemoveMember(info) {
    return info.accessId === 'agent2api';
}

/** 「移出池」按钮悬停文案：可点 / 不可点两种说明。 */
function removeTitle(info) {
    if (!canRemoveMember(info)) {
        return '该接入的池成员由它自己管理';
    }
    return '从网关池组里移出这个死成员（目录无此模型 / 已停用），连带清掉它的单号通道；直写网关，不走本页草稿保存。连续缺席到阈值后台会自动摘除，这里可抢先处理；活成员的加 / 移出走「能力档位」页';
}

/**
 * 从池里删掉一个死成员（目录无此模型 / 已停用）：直写网关池组，成功后重读计划。
 * 只对 Agent2API 的成员可用；请求体一律传**裸渠道 id** 与裸池 id（复合键网关认不出）。
 */
async function removeMember(m) {
    if (!canRemoveMember(m)) {
        memberError.value = '该接入的池成员由它自己管理，不能从这里移出';
        return;
    }
    const ok = await askConfirm({
        title: `从网关池组里移出 ${m.channelId} / ${m.model}？`,
        text: '移出后会连带清掉它的单号通道，直写网关、不走本页草稿保存。',
        okText: '移出',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    removing.value = memberKey(m);
    memberError.value = '';
    try {
        await updatePoolModel({
            provider: m.channelId,
            model: m.model,
            action: 'remove',
            poolId: m.poolId
        });
        await pullPlan();
    } catch (e) {
        memberError.value = `删成员失败：${e.message || e}`;
    } finally {
        removing.value = '';
    }
}

const filteredRows = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return rows.value;
    }
    return rows.value.filter(row => `${row.key} ${row.version} ${row.vendor} ${row.members.map(m => `${m.provider} / ${m.model}`).join(' ')}`.toLowerCase().includes(kw));
});

const scoredCount = computed(() => rows.value.filter(row => row.effective !== null && row.effective !== undefined).length);

/* ── 冗余 / 失效映射治理 ─────────────────────────────── */

/** 冗余条清单（弹窗用）：删掉也不改变任何成员归属的映射。 */
const redundantEntries = computed(() => {
    const map = aliasMap.value;
    const out = [];
    for (const [key, target] of Object.entries(map)) {
        if (aliasRedundant(map, key)) {
            const separator = key.indexOf('|');
            out.push({
                key,
                provider: key.slice(0, separator),
                model: key.slice(separator + 1),
                target,
                isWild: key.slice(0, separator) === '*'
            });
        }
    }
    return out;
});

/**
 * 失效映射清单：指向的渠道 × 模型不在当前模型池里（不参与调度；池里出现会自动生效）。
 * 映射键是裸渠道 id，比较用 member.channelId（任一接入有该渠道 × 模型就算命中）。
 */
const orphanEntries = computed(() => {
    const map = aliasMap.value;
    const out = [];
    for (const [key, target] of Object.entries(map)) {
        const separator = key.indexOf('|');
        const provider = key.slice(0, separator);
        const model = key.slice(separator + 1);
        if (provider === '*') {
            const used = poolMembers.value.some(m => normalizeModelId(m.model) === model);
            if (!used) {
                out.push({ key, provider, model, target, isWild: true });
            }
        } else {
            const used = poolMembers.value.some(m => String(m.channelId ?? '').trim().toLowerCase() === provider
                && normalizeModelId(m.model) === model);
            if (!used) {
                out.push({ key, provider, model, target, isWild: false });
            }
        }
    }
    return out;
});

/** 无主的自定义分：键不对应任何当前家族行（行并掉 / 成员走光后的残留），列出来可删。 */
const orphanScores = computed(() => {
    if (poolMembers.value.length === 0) {
        return [];   // 池还没读到：行不齐，先不判无主
    }
    const rowKeys = new Set(rows.value.map(row => row.key));
    const out = [];
    for (const [key, value] of Object.entries(cleanScores(routing.value.modelCapability))) {
        if (!rowKeys.has(key)) {
            out.push({ key, value });
        }
    }
    return out;
});

/** 删一条无主的自定义分（草稿层删键）。 */
function removeScoreKey(key) {
    if (routing.value.modelCapability && typeof routing.value.modelCapability === 'object' && !Array.isArray(routing.value.modelCapability)) {
        delete routing.value.modelCapability[key];
    }
}

const stats = computed(() => {
    if (isAliasMode.value) {
        // 归类页只报映射与成员归属，不重复报分数
        return [
            { label: '模型家族', value: rows.value.length, hint: '池成员按归类映射 / 知识库默认识别归组' },
            { label: '归类映射', value: Object.keys(aliasMap.value).length, hint: '架构师断言，优先于知识库默认识别' },
            { label: '冗余映射', value: redundantEntries.value.length, hint: '删掉也不改变任何成员归属' },
            { label: '失效映射', value: orphanEntries.value.length, hint: '指向的渠道 × 模型不在当前池里' }
        ];
    }
    // 评分页报分数覆盖情况
    return [
        { label: '模型家族', value: rows.value.length, hint: '池成员按归类映射 / 知识库默认识别归组' },
        { label: '有模型评分', value: scoredCount.value, hint: '自定义或权威参考' },
        { label: '其他组', value: rows.value.length - scoredCount.value, hint: '没分的模型，调度按最小够用兜底' },
        { label: '自定义分', value: Object.keys(cleanScores(routing.value.modelCapability)).length, hint: '手填分，优先于权威参考' }
    ];
});

/** 清理弹窗待清清单是否为空：两种模式各自的清单。 */
const cleanListEmpty = computed(() => (isAliasMode.value
    ? redundantEntries.value.length === 0
    : orphanScores.value.length === 0));

/**
 * 拉模型池成员（跨接入，只读；失败保留上次数据）。
 * 数据源是 fetchCatalog().pools：members 带复合键 provider 与裸 channelId，
 * 池对象带裸 poolKey（写网关用）与复合 id（展示 / 区分用）。
 */
async function pullPlan() {
    loadingPlan.value = true;
    try {
        const payload = await fetchCatalog();
        plan.value = { pools: Array.isArray(payload.pools) ? payload.pools : [] };
    } catch {
        // 保留上次数据
    } finally {
        loadingPlan.value = false;
    }
}

/* ── 就地改归属：一次只编辑一个成员 ───────────────────── */

const editing = ref(null);   // { member }：正在改的成员详情（成员表里那条）
const editTarget = ref('');
const editAll = ref(false);

/** 归属行下拉选项：现有能力行键；也允许直接输入新 id（独立成行）。 */
const rowKeyOptions = computed(() => rows.value.map(row => ({ label: row.key, value: row.key })));

/** 正在改的模型已有的单渠道条数（勾「应用到全部渠道」时会一并清掉）。 */
const editExactCount = computed(() => {
    if (!editing.value) {
        return 0;
    }
    const model = normalizeModelId(editing.value.member.model);
    let count = 0;
    for (const key of Object.keys(aliasMap.value)) {
        const separator = key.indexOf('|');
        if (key.slice(0, separator) !== '*' && key.slice(separator + 1) === model) {
            count += 1;
        }
    }
    return count;
});

/** 勾「应用到全部渠道」时的说明：写成通配条，已有的单渠道条会优先于通配、必须一并清掉。 */
const editAllHint = computed(() => {
    if (!editing.value) {
        return '';
    }
    const model = normalizeModelId(editing.value.member.model);
    return `写成通配条 *|${model} 管所有渠道；该模型已有的单渠道条 ${editExactCount.value} 条会一并清掉（否则它们优先，通配等于没写）`;
});

/** 归类草稿：确保 routing.modelAliases 是普通对象后返回它（改动都落这里，保存才生效）。 */
function draftAliases() {
    if (!routing.value.modelAliases || typeof routing.value.modelAliases !== 'object' || Array.isArray(routing.value.modelAliases)) {
        routing.value.modelAliases = {};
    }
    return routing.value.modelAliases;
}

function startEdit(member) {
    editing.value = { member };
    editTarget.value = member.rowKey;
    editAll.value = false;
}

function closeEdit() {
    editing.value = null;
    editTarget.value = '';
    editAll.value = false;
}

/**
 * 保存改归属：写精确渠道条；勾「应用到全部渠道」则清掉该模型单渠道条后写通配条。
 * 精确条的渠道键一律写**裸渠道 id**（知识库与配置跨接入共享；复合键写进去会静默失效）。
 */
function commitEdit() {
    const member = editing.value?.member;
    const target = normalizeModelId(editTarget.value);
    if (!member || !target) {
        return;
    }
    const model = normalizeModelId(member.model);
    const channelId = String(member.channelId ?? '').trim().toLowerCase();
    const draft = draftAliases();
    if (editAll.value) {
        // 通配条管所有渠道：先清掉该模型已有的单渠道条（否则它们优先，通配等于没写）
        for (const key of Object.keys(draft)) {
            if (key.slice(key.indexOf('|') + 1) === model) {
                delete draft[key];
            }
        }
        draft[`*|${model}`] = target;
    } else {
        draft[`${channelId}|${model}`] = target;
    }
    closeEdit();
}

/** 清掉成员上的映射（草稿层删键；未保存可「还原」撤销）。键是裸渠道 id。 */
function clearMemberAlias(member) {
    const draft = draftAliases();
    if (member.source === 'exact') {
        delete draft[`${String(member.channelId ?? '').trim().toLowerCase()}|${normalizeModelId(member.model)}`];
    } else if (member.source === 'wild') {
        delete draft[`*|${normalizeModelId(member.model)}`];
    }
}

/* ── 批量改分弹窗：全部家族行的自定义分集中改，落草稿、底部「保存」统一生效 ── */

const scoreOpen = ref(false);
/** 弹窗表格重挂载计数：还原 / 保存后配置整体换新，输入框清掉组件内部残留的旧显示值。 */
const scoreRev = ref(0);

/* ── 冗余清理弹窗 / 失效映射删条 ─────────────────────── */

const cleanOpen = ref(false);

/** 删一条映射（草稿层删键；未保存可「还原」撤销）。 */
function removeAliasKey(key) {
    delete draftAliases()[key];
}

/** 全部清理：按弹窗里的清单快照删（删完清单会随计算属性缩短）。 */
function confirmCleanup() {
    const list = redundantEntries.value.slice(0);
    const draft = draftAliases();
    for (const entry of list) {
        delete draft[entry.key];
    }
    cleanOpen.value = false;
}

/** 还原：配置回到上次装载值（一键丢弃本页全部未保存改动，先问一句）。 */
async function resetAll() {
    const ok = await askConfirm({
        title: '还原未保存的改动？',
        text: `会把本页 ${dirtyCount.value} 处未保存的改动恢复成上次保存/读取的值。`,
        okText: '还原',
        tone: 'danger'
    });
    if (!ok) {
        return;
    }
    reset();
    scoreRev.value += 1;
}

/** 保存：成功后配置装载值刷新，归类草稿随 routing 生效。 */
async function saveAll() {
    await save();
    scoreRev.value += 1;
}

onMounted(() => {
    refresh();
    pullPlan();
    // AIHOT 编程分：权威参考分的数据源（失败回退知识库分，不阻塞页面）
    loadAihot();
    // 渠道中文名走共享缓存，读不到就先显示 id
    ensureChannelMeta().catch(() => {});
});
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="模型 / 厂牌 / 渠道…"
                        class="acct-search"
                    />
                </div>
                <span v-if="!isAliasMode" class="muted-text acct-toolbar-note">
                    模型评分 = 自定义 ?? AIHOT 编程分；榜单没收录的模型回退知识库权威分。没分的归「其他」组，调度按最小够用兜底。调度时按来源类型比例扣减（官转 0 / 自部署 -5% / 转售 -10% / 未证 -12% / 无法确认 -15%）；本页显示模型基础分，渠道级减完的分看「调度排名」页
                </span>
                <span v-else class="muted-text acct-toolbar-note">
                    归类映射 = 架构师断言，优先于知识库默认识别；改归属 / 取消归类落草稿，底部「保存」才生效。冗余与失效映射走右上「清理冗余」
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="savedAt" class="refresh-note">已保存 · 新分即时参与选路</span>
                    <button
                        class="btn small"
                        :disabled="isAliasMode ? redundantEntries.length === 0 : orphanScores.length === 0"
                        :title="isAliasMode ? '删掉冗余归类映射（弹窗里确认）' : '删掉无主的自定义分（弹窗里确认）'"
                        @click="cleanOpen = true"
                    >
                        {{ isAliasMode ? '清理冗余' : '清理无主分' }}<template v-if="isAliasMode && redundantEntries.length > 0">（{{ redundantEntries.length }}）</template><template v-if="!isAliasMode && orphanScores.length > 0">（{{ orphanScores.length }}）</template>
                    </button>
                    <button v-if="!isAliasMode" class="btn small" title="全部模型家族的自定义分集中到一个弹窗里改（落草稿，底部「保存」生效）" @click="scoreOpen = true">批量改分</button>
                    <button class="btn small" :disabled="loadingPlan" @click="pullPlan">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>
            <div v-if="memberError" class="plan-notice danger">{{ memberError }}</div>

            <div class="stat-grid stat-grid-4">
                <div v-for="item in stats" :key="item.label" class="stat-card">
                    <div class="stat-label">{{ item.label }}</div>
                    <div class="stat-value">{{ item.value }}</div>
                    <div class="stat-hint">{{ item.hint }}</div>
                </div>
            </div>

            <div v-if="filteredRows.length === 0" class="empty acct-empty">还没有读到模型池，点右上角「刷新」试试</div>

            <!-- 家族卡片版式（照模型清单页）：一个模型家族一张染色卡，成员常显，不搞展开箭头 -->
            <div v-else class="acct-scroll">
                <section
                    v-for="row in filteredRows"
                    :key="row.key"
                    class="channel-section channel-tinted cap-family-card"
                    :class="{ 'cap-family-idle': row.usableCount === 0 }"
                    :style="rowCardTint(row)"
                >
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="cap-family-title">
                                <span class="channel-name">{{ row.independent ? row.key : (row.version ? row.version : row.key) }}</span>
                                <span v-if="row.explicitCount > 0" class="state-badge alias-badge" title="这一行有架构师配置的归类映射（下方成员表可逐条改）">归类</span>
                                <span
                                    class="cap-badge"
                                    :class="memberSourceClass({ source: row.explicitCount > 0 ? 'exact' : 'built-in' })"
                                    :title="rowSourceTitle(row)"
                                >{{ row.explicitCount > 0 ? '已配' : '默认' }}</span>
                                <span v-if="row.usableCount === 0" class="state-badge" title="这一行没有可用成员：成员都停用 / 死了，调度跳过">无可用成员</span>
                            </div>
                            <div class="channel-id cap-family-sub" :title="rowMembersTitle(row)">
                                {{ row.key }} · 成员 {{ row.members.length }} · 可用 {{ row.usableCount }}<template v-if="row.explicitCount > 0"> · 已配 {{ row.explicitCount }}</template><template v-if="row.redundantCount > 0"> · 冗余 {{ row.redundantCount }}</template>
                                <template v-if="row.vendor"> · 厂牌 {{ row.vendor }}</template>
                            </div>
                        </div>
                        <div v-if="!isAliasMode" class="channel-counts cap-family-scores">
                            <span class="cap-score-cell" :title="referenceTitle(row)">
                                <span class="cap-score-label">权威参考</span>
                                <span class="meta-main" :class="{ unknown: !row.reference }">{{ referenceText(row) }}</span>
                            </span>
                            <span class="cap-score-cell">
                                <span class="cap-score-label">自定义分</span>
                                <!-- 打分收进「批量改分」弹窗：卡头只留只读徽标，点击打开弹窗改 -->
                                <button
                                    class="score-open"
                                    :title="row.custom !== undefined
                                        ? `自定义分 ${row.custom}，点击去弹窗改 / 删`
                                        : '没配自定义分，按权威参考算；点击去弹窗配一个'"
                                    @click="scoreOpen = true"
                                >
                                    <span v-if="row.custom !== undefined" class="score-badge">{{ row.custom }}</span>
                                    <span v-else class="muted-text">未设置</span>
                                </button>
                            </span>
                            <span class="cap-score-cell" title="本页显示模型基础分（自定义 ?? AIHOT 编程分，未收录回退知识库分）。调度时按来源类型比例扣减（官转 0 / 自部署 -5% / 转售 -10% / 未证 -12% / 无法确认 -15%）；渠道级减完的分看「调度排名」页">
                                <span class="cap-score-label">模型评分</span>
                                <span v-if="row.effective !== null && row.effective !== undefined" class="score-badge">{{ row.effective }}</span>
                                <span v-else class="muted-text">其他组</span>
                            </span>
                        </div>
                    </div>
                    <div v-if="isAliasMode" class="cap-members">
                        <div class="cap-members-legend">
                            <span class="cap-legend-item"><span class="cap-badge cap-badge-exact">已配</span>单独配过映射</span>
                            <span class="cap-legend-item"><span class="cap-badge cap-badge-wild">通配</span>吃 *|模型 通配条</span>
                            <span class="cap-legend-item"><span class="cap-badge cap-badge-builtin">默认</span>没配映射，按知识库识别 / 归一化 id</span>
                            <span class="cap-legend-note">悬停徽标看这条为什么归到这行；改动是草稿，底部「保存」生效</span>
                        </div>
                        <table class="cap-members-table">
                            <colgroup>
                                <col class="cap-col-provider" />
                                <col class="cap-col-model" />
                                <col class="cap-col-row" />
                                <col class="cap-col-source" />
                                <col class="cap-col-ops" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>渠道</th>
                                    <th>模型</th>
                                    <th title="这一条最终归到哪一行：已配 / 通配的按架构师映射，默认的按知识库识别或归一化模型 id 独立成行">归属行（按什么归的）</th>
                                    <th title="已配 = 单独配了映射；通配 = 吃 *|模型 通配条；默认 = 没配映射">来源</th>
                                    <th>操作</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="(m, mi) in row.members" :key="mi" :class="{ 'cap-member-dim': m.redundant }">
                                    <td>
                                        <span class="cap-provider-cell">
                                            <ProviderLogo :provider="m.provider" :label="providerLabel(m.provider, { withAccess: false })" :size="16" :radius="4" />
                                            <span class="add-model-name" :title="m.provider">{{ providerLabel(m.provider, { withAccess: false }) }}</span>
                                            <span v-if="isFallbackProvider(m.provider)" class="chip status warn" title="候补渠道：平时不进候选池，候选耗尽后才作为正常候选参与选路"><i class="chip-dot"></i>候补</span>
                                            <AccessChip :access-id="m.accessId" />
                                        </span>
                                        <span class="account-sub">{{ m.provider }}</span>
                                        <span
                                            v-if="m.sharedAccesses.length > 0"
                                            class="cap-shared-note"
                                            :title="`同名渠道 ${m.channelId} 在 ${m.sharedAccesses.join('、')} 接入也有成员：归类映射 / 模型评分按裸渠道 id 存，改一处两边同时生效`"
                                        >与另一接入共用这份配置</span>
                                    </td>
                                    <td>
                                        <ModelName :provider="m.provider" :model="m.model" />
                                        <span v-if="m.state !== 'ok'" class="account-sub">{{ memberStateText(m) }}</span>
                                    </td>
                                    <td>
                                        <span class="plan-tier">{{ m.rowKey }}</span>
                                        <span v-if="m.redundant" class="cap-redundant-note">与不配一致 · 删了不变</span>
                                    </td>
                                    <td>
                                        <span class="cap-badge" :class="memberSourceClass(m)" :title="memberSourceTitle(m)">{{ memberSourceText(m) }}</span>
                                    </td>
                                    <td class="cap-member-ops">
                                        <button class="btn small" title="改这条的归属行（草稿，底部「保存」生效）" @click="startEdit(m)">改归属</button>
                                        <button
                                            v-if="m.source !== 'built-in'"
                                            class="btn small"
                                            :title="clearTitle(m)"
                                            @click="clearMemberAlias(m)"
                                        >取消归类</button>
                                        <!-- 移出池只对 Agent2API 可点：别的接入的池成员由它自己管理，置灰不隐藏（否则看着像缺功能）。
                                             置灰按钮浏览器不弹它自己的 title，外面包一层 span 挂提示（间距照 .btn + .btn 的 6px） -->
                                        <span
                                            v-if="m.state !== 'ok'"
                                            class="cap-remove-wrap"
                                            :title="canRemoveMember(m) ? '' : '该接入的池成员由它自己管理'"
                                        >
                                            <button
                                                class="btn small"
                                                :disabled="!canRemoveMember(m) || removing === memberKey(m)"
                                                :title="removeTitle(m)"
                                                @click="removeMember(m)"
                                            >{{ removing === memberKey(m) ? '移出中…' : '移出池' }}</button>
                                        </span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>

                        <!-- 就地改归属编辑条：勾「应用到全部渠道」写成通配条 -->
                        <div v-if="editing && editing.member.rowKey === row.key" class="cap-member-editor">
                            <span class="cap-editor-label">改归属</span>
                            <span class="cap-editor-member" :title="editing.member.provider + ' / ' + editing.member.model">
                                {{ providerLabel(editing.member.provider, { withAccess: false }) }} / {{ editing.member.model }}
                            </span>
                            <span class="muted-text">→</span>
                            <n-select
                                v-model:value="editTarget"
                                size="small"
                                filterable
                                tag
                                clearable
                                placeholder="现有行键 / 输入独立 id"
                                :options="rowKeyOptions"
                                class="cap-editor-select"
                            />
                            <label class="cap-editor-all" title="写成通配条 *|模型：一条管所有渠道（精确条优先于通配条）">
                                <n-checkbox v-model:checked="editAll" size="small" />
                                <span>应用到全部渠道</span>
                            </label>
                            <button class="btn small primary" :disabled="!editTarget" @click="commitEdit">保存改动</button>
                            <button class="btn small" @click="closeEdit">取消</button>
                            <span v-if="editAll" class="account-sub cap-editor-hint">{{ editAllHint }}</span>
                        </div>
                    </div>
                </section>
            </div>

            <!-- 失效映射：只在归类页展示（指向的渠道 × 模型不在当前池里，不隐形、可删） -->
            <div v-if="isAliasMode && orphanEntries.length > 0" class="cap-orphan">
                <div class="cap-orphan-head">失效映射 {{ orphanEntries.length }} 条 · 指向的渠道 × 模型不在当前模型池里，不参与调度；池里出现会自动生效</div>
                <table class="plan-table">
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>模型</th>
                            <th>归到</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="entry in orphanEntries" :key="entry.key">
                            <td>
                                <template v-if="entry.isWild">*（全部渠道）</template>
                                <template v-else>{{ providerLabel(entry.provider) }}</template>
                                <span class="account-sub">{{ entry.provider }}</span>
                            </td>
                            <td><ModelName :provider="entry.provider" :model="entry.model" /></td>
                            <td><span class="plan-tier">{{ entry.target }}</span></td>
                            <td><button class="btn small" title="从草稿里删掉这条失效映射" @click="removeAliasKey(entry.key)">删</button></td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="save-bar">
                <div class="save-bar-text">
                    <span v-if="dirtyCount > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="muted-text">没有未保存的修改</span>
                </div>
                <div class="save-bar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetAll">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="saveAll">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">保存写配置库 modelCapability + modelAliases 字段 · 调度器热加载即时生效</span>
                <span v-if="!isAliasMode" class="footer-note">权威参考分 = AIHOT 编程榜（每天 12:00 同步 · 榜单更新于 {{ aihotMeta.updatedText || '—' }}）</span>
                <span v-if="!isAliasMode" class="footer-note">跨渠道排序：尝试顺序（本单可服务条目最小规格档，1 起）→ 模型评分 → 实测健康分 → 官方来源 → 换号档 → 进行中</span>
            </div>

            <!-- 批量改分弹窗：全部家族行的自定义分集中改，改动落草稿、底部「保存」统一生效 -->
            <div v-if="scoreOpen" class="acct-modal-mask" @click.self="scoreOpen = false">
                <div class="acct-modal cap-score-modal" role="dialog" aria-label="批量改分">
                    <div class="acct-modal-head">
                        <div>
                            <div class="acct-modal-title">批量改分</div>
                            <div class="acct-modal-sub">一次改多个模型家族的自定义分 · 留空 = 用 AIHOT 编程分 · 只动草稿，底部「保存」才生效</div>
                        </div>
                        <button class="btn small" @click="scoreOpen = false">关闭</button>
                    </div>
                    <div v-if="filteredRows.length === 0" class="empty acct-empty">没有可改的模型家族</div>
                    <table v-else :key="scoreRev" class="plan-table cap-score-table">
                        <thead>
                            <tr>
                                <th>模型家族</th>
                                <th>权威参考</th>
                                <th>自定义分</th>
                                <th>模型评分</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in filteredRows" :key="row.key">
                                <td>
                                    <span class="add-model-name" :title="row.key">{{ row.independent ? row.key : (row.version || row.key) }}</span>
                                    <span class="account-sub">{{ row.key }}</span>
                                </td>
                                <td>
                                    <span :class="{ unknown: !row.reference }">{{ referenceText(row) }}</span>
                                </td>
                                <td>
                                    <span class="score-wrap">
                                        <n-input-number
                                            :value="row.custom"
                                            size="small"
                                            :min="0"
                                            :max="100"
                                            :show-button="false"
                                            clearable
                                            placeholder="留空用权威"
                                            class="score-input"
                                            @update:value="value => setScore(row, value)"
                                        />
                                    </span>
                                </td>
                                <td>
                                    <span v-if="row.effective !== null && row.effective !== undefined" class="score-badge">{{ row.effective }}</span>
                                    <span v-else class="muted-text">其他组</span>
                                </td>
                                <td>
                                    <button
                                        v-if="row.custom !== undefined && row.custom !== null"
                                        class="score-del"
                                        :title="scoreDelTitle(row)"
                                        @click="delScore(row)"
                                    >×</button>
                                    <span v-else class="muted-text">—</span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                    <div class="cap-clean-foot">
                        <button class="btn small primary" @click="scoreOpen = false">完成</button>
                    </div>
                </div>
            </div>

            <!-- 清理弹窗：score 模式清无主分，alias 模式清冗余映射；删前过目，确认才动草稿 -->
            <div v-if="cleanOpen" class="acct-modal-mask" @click.self="cleanOpen = false">
                <div class="acct-modal cap-clean-modal" role="dialog" :aria-label="isAliasMode ? '清理冗余映射' : '清理无主分'">
                    <div class="acct-modal-head">
                        <div>
                            <div class="acct-modal-title">{{ isAliasMode ? '清理冗余映射' : '清理无主分' }}</div>
                            <div class="acct-modal-sub">{{ isAliasMode ? '冗余映射 = 删掉也不改变任何成员归属 · 只动草稿，底部「保存」才生效' : '无主分 = 没有成员再用到 · 只动草稿，底部「保存」才生效' }}</div>
                        </div>
                        <button class="btn small" @click="cleanOpen = false">关闭</button>
                    </div>
                    <div v-if="cleanListEmpty" class="empty acct-empty">{{ isAliasMode ? '没有冗余条' : '没有无主的分' }}</div>
                    <template v-else>
                        <template v-if="isAliasMode && redundantEntries.length > 0">
                            <div class="cap-clean-section">冗余归类映射 {{ redundantEntries.length }} 条</div>
                            <table class="plan-table cap-clean-table">
                                <thead>
                                    <tr>
                                        <th>渠道</th>
                                        <th>模型</th>
                                        <th>归到</th>
                                        <th>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="entry in redundantEntries" :key="entry.key">
                                        <td>
                                            <template v-if="entry.isWild">*（全部渠道）</template>
                                            <template v-else>{{ providerLabel(entry.provider) }}</template>
                                            <span class="account-sub">{{ entry.provider }}</span>
                                        </td>
                                        <td><ModelName :provider="entry.provider" :model="entry.model" /></td>
                                        <td><span class="plan-tier">{{ entry.target }}</span></td>
                                        <td><button class="btn small" title="从草稿里删掉这条冗余映射" @click="removeAliasKey(entry.key)">删</button></td>
                                    </tr>
                                </tbody>
                            </table>
                            <div class="cap-clean-foot">
                                <button class="btn small primary" @click="confirmCleanup">
                                    全部清理（{{ redundantEntries.length }}）
                                </button>
                            </div>
                        </template>
                        <template v-if="!isAliasMode && orphanScores.length > 0">
                            <div class="cap-clean-section">无主的自定义分 {{ orphanScores.length }} 条 · 没有成员再用到这个键，可删</div>
                            <table class="plan-table cap-clean-table">
                                <thead>
                                    <tr>
                                        <th>行键</th>
                                        <th>分数</th>
                                        <th>操作</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="item in orphanScores" :key="item.key">
                                        <td class="add-model-name" :title="item.key">{{ item.key }}</td>
                                        <td>{{ item.value }}</td>
                                        <td><button class="btn small" title="从草稿里删掉这条无主分" @click="removeScoreKey(item.key)">删</button></td>
                                    </tr>
                                </tbody>
                            </table>
                        </template>
                    </template>
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* 「移出池」按钮外面包一层 span 挂置灰提示（置灰按钮不弹自己的 title）：
   外层 span 接替 .cap-member-ops .btn + .btn 的 6px 间距，视觉不变 */
.cap-remove-wrap {
    display: inline-block;
    margin-left: 6px;
}

/* 「与另一接入共用这份配置」小字：独占一行，不跟渠道 id 挤在同一行被裁掉 */
.cap-shared-note {
    display: block;
    margin-left: 0;
    color: var(--muted);
    font-size: 10px;
    line-height: 1.4;
}

/* 成员来源图例：浅底细边一条，悬停说明跟在右侧 */
.cap-members-legend {
    padding: 6px 8px 8px;
    border: 1px solid #e4e9f3;
    border-radius: 8px;
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
    margin-bottom: 8px;
}

/* 失效映射区：浅琥珀底 + 左色条，和正常成员表分开 */
.cap-orphan {
    border: 1px solid #fde68a;
    border-left: 3px solid #f59e0b;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #fffdf7 0%, #fffaf0 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 两个治理弹窗：白底渐变 + 更深的浮层阴影 */
.cap-score-modal,
.cap-clean-modal {
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 24px 64px -24px rgba(15, 23, 42, 0.45);
}

/* 归属行胶囊：软底细边，与成员表表头同一语言 */
.plan-tier {
    border: 1px solid #dbe2f0;
    background: linear-gradient(180deg, #ffffff 0%, #f3f6fd 100%);
    color: #4338ca;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
</style>
