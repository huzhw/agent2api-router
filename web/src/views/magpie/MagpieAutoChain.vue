<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchAccessState } from '../../api.js';
import { fmtClock, fmtDateTime } from '../../format.js';

/**
 * Magpie 的「自动链路」页（只读）：说明 Router 对 Magpie 接入自动做了什么、写不写配置。
 * Magpie 接入是零写接入：不写 Magpie 配置、不建组、不改模型勾选 / 上限 / 代理；
 * 只读 Magpie 的账号 / 模型 / 额度 / 上限 / 代理，选路时带 X-Magpie-Account 头定向到活跃号。
 */
const props = defineProps({
    accessId: { type: String, default: 'magpie' }
});

const REFRESH_MS = 30000;
const accessRow = ref(null);
const state = ref(null);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;

async function load() {
    loading.value = true;
    try {
        const [accessPayload, accessState] = await Promise.all([
            fetchAccess(),
            fetchAccessState(props.accessId)
        ]);
        accessRow.value = (accessPayload?.list ?? []).find(item => item.id === props.accessId) ?? null;
        state.value = accessState;
        updatedAt.value = Date.now();
        error.value = '';
    } catch (e) {
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    load();
    timer = setInterval(load, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});

const capabilities = computed(() => {
    const labels = {
        singleAccount: '单号定向',
        catalog: '模型目录',
        balance: '余额',
        checkin: '签到',
        groups: '单号组',
        usage: '独立用量'
    };
    const caps = accessRow.value?.capabilities ?? {};
    return Object.entries(labels).map(([key, label]) => ({
        key,
        label,
        on: caps[key] === true
    }));
});

const cards = [
    {
        key: 'sync',
        title: '接入同步（只读）',
        rule: '开机与每 30 秒调用适配器 sync；快照 15 秒缓存。请求 /v1/magpie/accounts?models=1、/v1/models、/v1/magpie/quotas。',
        action: '只更新 Router 自己的接入快照；不写 Magpie 配置。',
        source: 'access/magpie/index.js · refresh()'
    },
    {
        key: 'target',
        title: '单号定向（出站）',
        rule: '选路选定账号后，出站请求带 X-Magpie-Account: <账号 pin>，模型写成 raccoon/<model>。',
        action: '一个请求只发给选中的那个 Magpie 账号；不建 acct-* 单号组。',
        source: 'access/magpie/index.js · resolveTarget()'
    },
    {
        key: 'limiter',
        title: '用量上限（限制器）',
        rule: '读 providers.json 的 accountCaps / accountWindowCaps / accountWindowAmounts，映射成 limiterGroups / limiterStates。',
        action: '任一窗口达到上限 → 该号 routable=false，不参与选路；上限本身归 Magpie 维护。',
        source: 'access/magpie/index.js · capWindowsOf()'
    },
    {
        key: 'proxy',
        title: '代理 / 出口',
        rule: '读 providers.json 的 accountProxies[账号 user 小写]（没有则 provider 的 proxy），归一成 meta.proxy。',
        action: '用于账号页展示与出口锁（lockScope=channelEgress）；实际出站代理由 Magpie 执行。',
        source: 'access/magpie/index.js · proxyOf()'
    },
    {
        key: 'failure',
        title: '失败分级',
        rule: 'access=magpie 的专属规则：用量上限 429 usage cap reached、raccoon 积分不足 400/1000007。',
        action: '只冷却该号、不退避渠道、不罚渠道换号锁；通用 HTTP 分级照用。',
        source: 'shared/providerFailureRules.js · magpie-*'
    },
    {
        key: 'write',
        title: '写操作',
        rule: '无。Router 不写 Magpie 的 providers.json / plugin-auth.json / SQLite，不调 Magpie 写接口。',
        action: '账号、代理、上限、模型勾选都到 Magpie 自己维护。',
        source: '零 Magpie 写操作'
    }
];
</script>

<template>
    <div class="mp-page">
        <section class="mp-card">
            <header class="mp-head">
                <div>
                    <div class="mp-title">自动链路 · Magpie</div>
                    <div class="mp-sub">
                        Router 对 Magpie 接入自动做了什么：只读同步 + 选路定向；<strong>不写 Magpie 配置</strong>。
                        当前健康：{{ accessRow?.health?.ok ? '正常' : (accessRow?.error || '未就绪') }}
                        · 同步于 {{ fmtDateTime(accessRow?.syncedAt) }} · 规模 {{ accessRow?.scale?.accounts ?? state?.summary?.accounts ?? 0 }} 账号 / {{ state?.models?.total ?? 0 }} 模型
                    </div>
                </div>
                <div class="mp-actions">
                    <span class="refresh-note">更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="load">刷新</button>
                </div>
            </header>

            <div v-if="error" class="mp-alert danger">{{ error }}</div>

            <div class="mp-caps">
                <span class="mp-caps-label">能力位</span>
                <span v-for="cap in capabilities" :key="cap.key" class="mp-cap" :class="{ on: cap.on }">
                    {{ cap.label }}{{ cap.on ? '' : '（不支持）' }}
                </span>
            </div>

            <div class="mp-cards">
                <article v-for="card in cards" :key="card.key" class="mp-item">
                    <div class="mp-item-title">{{ card.title }}</div>
                    <div class="mp-row"><span class="mp-k">规则</span><span class="mp-v">{{ card.rule }}</span></div>
                    <div class="mp-row"><span class="mp-k">动作</span><span class="mp-v">{{ card.action }}</span></div>
                    <div class="mp-row"><span class="mp-k">来源</span><span class="mp-v mono">{{ card.source }}</span></div>
                </article>
            </div>

            <footer class="mp-foot">
                <span>只读说明页 · 不改任何配置</span>
                <span>Magpie 接入 = 只读路由层</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
.mp-page { padding: 12px 14px; }
.mp-card { background: var(--panel, #fff); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.mp-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.mp-title { font-size: 13px; font-weight: 600; }
.mp-sub { margin-top: 4px; max-width: 92ch; font-size: 11.5px; color: var(--muted); line-height: 1.6; }
.mp-actions { display: flex; align-items: center; gap: 8px; }
.mp-alert { margin: 10px 16px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
.mp-alert.danger { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
.mp-caps { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid var(--line); background: #fbfcff; }
.mp-caps-label { font-size: 11px; color: var(--muted); margin-right: 4px; }
.mp-cap { padding: 1px 8px; border-radius: 99px; font-size: 11px; border: 1px solid var(--line); color: var(--muted); background: #fff; }
.mp-cap.on { color: #15803d; background: #f0fdf4; border-color: #bbf7d0; }
.mp-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 10px; padding: 12px 16px; }
.mp-item { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; background: #fff; }
.mp-item-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.mp-row { display: flex; gap: 8px; font-size: 11.5px; line-height: 1.65; }
.mp-row + .mp-row { margin-top: 3px; }
.mp-k { flex: 0 0 34px; color: var(--muted); }
.mp-v { min-width: 0; color: var(--text); word-break: break-word; }
.mp-foot { display: flex; justify-content: space-between; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); background: #fbfcff; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
