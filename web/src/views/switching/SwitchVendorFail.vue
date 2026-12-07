<script setup>
import { computed, onMounted, ref } from 'vue';
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';
import { fetchExternalInflight } from '../../api.js';
import { FIXED_FAILURE_SEC, CONTEXT_CAP_MIN_TOKENS, EXTERNAL_INFLIGHT_POLICY } from '../../../../shared/failureDurations.js';
import { EXTERNAL_INFLIGHT_TARGETS, PANEL_INFLIGHT_CODE } from '../../../../shared/externalInflight.js';
import { PROVIDER_FAILURE_RULES } from '../../../../server/src/providerFailureRules.js';
import { ensureChannelMeta, providerLabel, familyMembersOf } from '../../composables/useChannelMeta.js';

/**
 * 换号规则 · 渠道专属失败：按渠道识别的失败，怎么认、歇谁、歇多久、影响面。
 * 通用分级（429 / 401 / 403 / 5xx / 慢响应等）留在「失败重试」页，本页只写各渠道的专属规则。
 */
const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();

/**
 * 外部并发闸的实时读数（只读）：受闸渠道的上游入口当前在飞几路、上限几路。
 * 读不到就不显示数字，只保留规则说明。
 */
const gate = ref(null);

async function loadGate() {
    try {
        gate.value = await fetchExternalInflight();
    } catch {
        gate.value = null;
    }
}

/** 入口读数文案：有新鲜读数写「在飞 x / 上限 y」，否则写「暂无读数（放行）」。 */
function gateReading(target) {
    const live = (gate.value?.targets ?? []).find(item => item.provider === target.provider);
    if (!live || !live.fresh) {
        return '暂无读数（放行）';
    }
    return `在飞 ${live.inflight} / 上限 ${live.maxConcurrent}`;
}

/** 入口在飞数最多到几路还可以发：发出去之后仍要给其它调用方留够 reserve 路。 */
function gateThreshold(target) {
    const live = (gate.value?.targets ?? []).find(item => item.provider === target.provider);
    const max = Number(live?.maxConcurrent);
    if (!Number.isFinite(max) || max <= 0) {
        return '—';
    }
    return `${max - 1 - target.reserve} 路`;
}

/**
 * 每条专属规则覆盖哪些渠道（2026-12-06 起按渠道族）：
 * 规则表里的 provider 是族键，同族插件条目（<base>-plugin / <base>-cn）同样吃这条规则
 * ——后端 matchProviderRule 就是这么匹配的。但族成员必须读**实际族表**
 * （/api/router/families，familyMembersOf），不能按后缀硬猜：lobsterai / loomy 没有插件条目，
 * 写出来就是假信息。族表没载入时退回规则自己的 provider。
 */
const ruleCoverage = computed(() => {
    const byProvider = new Map();
    for (const rule of PROVIDER_FAILURE_RULES) {
        const base = String(rule.provider ?? '');
        if (!base) {
            continue;
        }
        if (!byProvider.has(base)) {
            byProvider.set(base, familyMembersOf(base));
        }
    }
    return byProvider;
});

/** 规则覆盖渠道的人话：主渠道显示名 + 族成员 id（有成员才列；成员读实际族表） */
function coverageOf(provider) {
    const ids = ruleCoverage.value.get(provider) ?? [provider];
    const head = providerLabel(provider) || provider;
    if (ids.length <= 1) {
        return head;
    }
    return head + '（族：' + ids.join(' / ') + '）';
}

onMounted(() => {
    ensureChannelMeta().catch(() => {
        // 显示名读不到就显示 provider id
    });
    loadGate();
});

/** 回通用失败页：改 hash，由 App.vue 的 hashchange 切页。 */
function goFailure() {
    window.location.hash = '#sw-fail';
}
</script>

<template>
    <SwitchShell
        :stage="0"
        :flow="false"
        lead="渠道专属失败：先按渠道识别，没命中再走「失败重试」的通用分级"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stageVendor">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">渠道专属失败：按渠道识别，单独定锁</div>
                        <div class="plan-sw-sub">LobsterAI / Loomy / Trae / Tabbit / CodeArts 五类，加入口并发已满 · 其余失败沿用「失败重试」页的通用分级</div>
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">命中渠道规则 → 按本页锁号 / 退避 / 排除条目</span>
                    <span class="sw-chip info">没命中 → 回「失败重试」页按通用分级</span>
                </div>
                <div class="plan-sw-legend">
                    <span class="plan-sw-exit-label">行色</span>
                    <span class="sw-chip danger">歇该号</span>
                    <span class="sw-chip warn">歇整渠道 / 条目</span>
                </div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-what" />
                        <col class="c-cover" />
                        <col class="c-how" />
                        <col class="c-lock" />
                        <col class="c-impact" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>怎么认（上游返回）</th>
                            <th>覆盖渠道（按族）</th>
                            <th>歇谁</th>
                            <th>歇多久</th>
                            <th>影响面</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr class="row-acct">
                            <td>LobsterAI 额度码 40301（错误体 upstream_code）</td>
                            <td class="vendor-cover">{{ coverageOf('lobsterai') }}</td>
                            <td>该号</td>
                            <td class="num">冷却 {{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiCreditLock * 1000) }}（固定值）</td>
                            <td>账号对该模型无权益 / 积分耗尽（跑爆积分后撞它，签到补分后同号即恢复）；只歇该号、不退避渠道，本单换渠道重试；失败换号锁 {{ fmtDuration(eff.failLock * 1000) }} 秒内同渠道不换号，到期后自动改用同渠道其它号</td>
                        </tr>
                        <tr class="row-acct">
                            <td>LobsterAI 风控码 40302（错误体 upstream_code）</td>
                            <td class="vendor-cover">{{ coverageOf('lobsterai') }}</td>
                            <td>该号 + 整渠道</td>
                            <td class="num">号锁 {{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze * 1000) }} / 渠道退避 {{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000) }}</td>
                            <td>上游临时限制账号，换号撞同一堵墙；本单换渠道重试，客户端拿到正常回答；冻结期间整条 LobsterAI 不接新单，{{ fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000) }} 后坏号仍在冷却、自动改用同渠道其它号</td>
                        </tr>
                        <tr class="row-acct">
                            <td>Loomy 上游 4xx（400 / 413 / 422，错误码以 _upstream 结尾）</td>
                            <td class="vendor-cover">{{ coverageOf('loomy') }}</td>
                            <td>该号 + 整渠道</td>
                            <td class="num">号锁 {{ fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000) }} / 渠道退避 {{ fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000) }}（固定值）</td>
                            <td>插件判定请求参数不兼容、要求换 provider；本单换渠道重试，客户端拿到正常回答；冻结期间整条 Loomy 不接新单，{{ fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000) }} 后坏号仍在冷却、自动改用同渠道其它号</td>
                        </tr>
                        <tr class="row-chan">
                            <td>Trae 传输失败（502，trae_transport / 文案「上游未接受本次请求」）</td>
                            <td class="vendor-cover">{{ coverageOf('trae') }}</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">排除 {{ fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000) }}（固定值）</td>
                            <td>插件判定连接或服务异常；只挡这一条，同渠道其它模型照常；本单换渠道重试</td>
                        </tr>
                        <tr class="row-acct">
                            <td>Trae 签到「暂时拒绝，请稍后手动重试」（每日签到链路，不是模型转发失败）</td>
                            <td>不锁号 / 不锁渠道</td>
                            <td class="num">当天主轮与复检不再打；晚场（19:00–22:00）限 2 次补试</td>
                            <td>风控粘性拒绝：白天连打连拒、晚间放行（网关流水实证跨 0 点资格刷新，不是滚动 24h 窗口）；当晚翻不了案留次日主轮重新分级，账号本身不受影响</td>
                        </tr>
                        <tr class="row-chan">
                            <td>Tabbit 工具声明超预算（400 / 413 / 422，web_tools_invalid_request / 文案含「输入预算」）</td>
                            <td class="vendor-cover">{{ coverageOf('tabbit') }}</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">大请求（估算 ≥ {{ CONTEXT_CAP_MIN_TOKENS / 10000 }} 万 token）记 {{ fmtDuration(eff.contextCap * 1000) }} 上下文上限</td>
                            <td>本单换渠道重试；后续同样大的请求绕开该条目，小请求照常</td>
                        </tr>
                        <tr class="row-chan">
                            <td>CodeArts 请求体超上限（400，codearts_invalid_input / 文案「CodeArts 请求约 N MiB，超过上游 10 MiB 上限」）</td>
                            <td class="vendor-cover">{{ coverageOf('codearts') }}</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">大请求（估算 ≥ {{ CONTEXT_CAP_MIN_TOKENS / 10000 }} 万 token）记 {{ fmtDuration(eff.contextCap * 1000) }} 上下文上限</td>
                            <td>插件转发前自查请求体超过上游 10 MiB 硬上限（只属于 CodeArts 一家，accio 64 MiB、deepseek-web 32 MiB 都更宽）；本单换渠道重试；后续同样大的请求绕开该条目，小请求照常</td>
                        </tr>
                        <tr class="row-chan">
                            <td>CodeArts 内容审核拒答（400 / 403，content_filter / codearts_content_blocked / 正文含「InferHub.ModelArts.81011」/「内容策略终止」）</td>
                            <td class="vendor-cover">{{ coverageOf('codearts') }}</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">排除 {{ fmtDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude * 1000) }}（固定值）</td>
                            <td>上游内容审核判「不该回答」，内容触发与号无关——不锁号（同渠道换号只会再废一个号）、不退避渠道；本单换渠道重试，{{ fmtDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude * 1000) }} 后该条目自动恢复，不误伤后续正常内容</td>
                        </tr>
                        <tr class="row-acct">
                            <td>CodeArts 账号积分耗尽（400 / 403，正文含「TM.00001050」/「credits have been exhausted」）</td>
                            <td class="vendor-cover">{{ coverageOf('codearts') }}</td>
                            <td>该号</td>
                            <td class="num">冷却 {{ fmtDuration(FIXED_FAILURE_SEC.codeartsCreditLock * 1000) }}（固定值）</td>
                            <td>账号活动积分用完（上游提示领取活动积分或升级套餐）；积分耗尽是号的问题、同渠道其它号余额正常——只歇该号、不退避渠道、不罚渠道换号锁，本单换渠道重试，客户端拿到正常回答；余额闸读到 0 后同号不会再被选中</td>
                        </tr>
                        <tr class="row-acct">
                            <td>OfficeAce AppKey 偶发失效（401，正文含「APIG.1009」/「AppKey or AppSecret is invalid」）</td>
                            <td class="vendor-cover">{{ coverageOf('officeace') }}</td>
                            <td>该号</td>
                            <td class="num">冷却 {{ fmtDuration(FIXED_FAILURE_SEC.officeaceAuthLock * 1000) }}（固定值）</td>
                            <td>华为 MaaS 回 AppKey / AppSecret 无效，但实测同号撞完 401 一分钟后又能 200——是上游鉴权偶发拒绝，不是凭证永久失效；只歇该号一小段、不退避渠道、不罚渠道换号锁，本单换渠道重试，客户端拿到正常回答</td>
                        </tr>
                        <tr class="row-acct">
                            <td>OfficeAce 未接入华为云 MaaS（400，MaaSNotLinked / 文案「还没有接入华为云 MaaS」）</td>
                            <td class="vendor-cover">{{ coverageOf('officeace') }}</td>
                            <td>该号</td>
                            <td class="num">冷却 {{ fmtDuration(FIXED_FAILURE_SEC.officeaceMaasLock * 1000) }}（固定值）</td>
                            <td>账号能登录但凭据里没有 modelAppKey，要到 OfficeAce 客户端完成一次「接入华为云 MaaS 模型」；这是账号配置缺口、与请求内容无关，只歇该号一段时间、本单换渠道重试，接入后下一轮同步自动恢复</td>
                        </tr>
                        <tr class="row-acct">
                            <td>qwenwork 上游拒绝访问（403，runtime_upstream_error / 文案「上游拒绝了本次访问，请检查权限、策略或服务地区」）</td>
                            <td class="vendor-cover">{{ coverageOf('qwenwork') }}</td>
                            <td>该号 + 该「渠道 × 模型」条目</td>
                            <td class="num">号冷却 {{ fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedAccountLock * 1000) }} / 条目排除 {{ fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedModelExclude * 1000) }}（固定值）</td>
                            <td>网关把上游策略性拒绝包成通用 403，实测同一天多个不同账号都撞它、同渠道另一个号照常——不是凭证失效；只歇该号与该条目、不退避整条渠道、不加失败换号锁，本单换渠道重试，客户端拿到正常回答</td>
                        </tr>
                        <tr v-for="target in EXTERNAL_INFLIGHT_TARGETS" :key="target.provider" class="row-chan">
                            <td>{{ target.label }} 入口并发已满（503，业务码或文案含「{{ PANEL_INFLIGHT_CODE }}」）</td>
                            <td class="vendor-cover">{{ coverageOf(target.provider) }}</td>
                            <td>整条渠道（不锁号）</td>
                            <td class="num">退避 {{ fmtDuration(EXTERNAL_INFLIGHT_POLICY.backoffSec * 1000) }} 起步；{{ Math.round(EXTERNAL_INFLIGHT_POLICY.escalateWindowSec / 60) }} 分钟内连续 {{ EXTERNAL_INFLIGHT_POLICY.escalateCount }} 次升到 {{ fmtDuration(EXTERNAL_INFLIGHT_POLICY.escalateBackoffSec * 1000) }}</td>
                            <td>渠道上游是别的号池入口，入口的并发总闸满了——是「此刻忙」不是号坏；不锁号，退避整条渠道，本单换渠道重试，客户端拿到正常回答</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-cap">发之前先看：外部并发闸</div>
                <div class="plan-notice info">
                    <div v-for="target in EXTERNAL_INFLIGHT_TARGETS" :key="target.provider">
                        {{ providerLabel(target.provider) || target.label }} 的上游入口当前 <b>{{ gateReading(target) }}</b>。
                        入口在飞不超过 <b>{{ gateThreshold(target) }}</b> 才发（发出去之后仍给入口的其它调用方留 {{ target.reserve }} 路）；
                        超过就只跳过这一次、不写冷却，下一个请求重新看。
                    </div>
                    读数每秒刷新一次；读不到或读数过期一律放行，真被入口拒掉再按上一行的规则退避。
                </div>
                <div class="plan-sw-cap">与通用规则的关系</div>
                <div class="plan-notice info">
                    先按渠道专属识别（错误码 / 文案 / 渠道 id），命中就按上表处理；没命中再回「失败重试」页按 429 / 401 / 403 / 5xx / 慢响应等通用分级处理。
                    渠道专属规则不改变通用重试上限与重试预算。
                    <br />按渠道族命中：规则表里的渠道是族键，同一家上游的插件条目（<code>&lt;base&gt;-plugin</code> / <code>&lt;base&gt;-cn</code>，如 <code>trae-cn</code>、<code>codearts-plugin</code>）同样吃这条规则，
                    「覆盖渠道」列已按族列出；同族共享惩罚状态（单活跃号 / 在飞 / 退避 / 换号锁 / 条目排除），一处撞规则全族生效。
                </div>
                <div class="plan-sw-more">
                    <button class="btn small" type="button" @click="goFailure">← 回「失败重试」页看通用分级</button>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>
