<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';
import { FIXED_FAILURE_SEC } from '../../../../shared/failureDurations.js';

/**
 * 换号规则 · 第 5 环「失败重试」：失败分级歇号 / 歇渠道，重试重新选路。
 * 固定时长取 shared/failureDurations.js，可配值取共享 composable。
 */
const { loading, updatedAt, refreshLocal, eff, overflowLine, stageTitles } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="5"
        lead="第 5 环 · 失败重试：分级歇号 / 歇渠道，重试重新选路"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage5">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title"><span class="plan-sw-step">5</span>失败分级歇，重试重新选路</div>
                        <div class="plan-sw-sub">号歇号、渠道歇渠道，互不牵连 · 惩罚类失败另加 {{ eff.failLock }} 秒换号锁（额度耗尽、纯客户端错误不加），同渠道不换号 · 歇完自动恢复</div>
                    </div>
                </div>
                <div class="plan-sw-legend">
                    <span class="plan-sw-exit-label">行色</span>
                    <span class="sw-chip danger">歇该号</span>
                    <span class="sw-chip warn">歇整渠道</span>
                    <span class="sw-chip muted">不重试不冷却</span>
                </div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-what" />
                        <col class="c-how" />
                        <col class="c-lock" />
                        <col class="c-impact" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>上游返回</th>
                            <th>歇谁</th>
                            <th>歇多久</th>
                            <th>影响面</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr class="row-chan">
                            <td>会罚渠道的失败（通用）</td>
                            <td>该渠道换号锁</td>
                            <td class="num">{{ eff.failLock }} 秒（独立于账号锁）</td>
                            <td>锁期内同渠道不换号，本单重试与后续请求都换其他渠道；账号锁照原规则各管各的。豁免（不加这把失败换号锁，见对应行）：额度耗尽类（429 / 402 / 403 / 400 的余额或积分耗尽）、400 / 404 这类纯客户端错误、403 区域限制、号×模型不可用、网关 503 限制器拦下（不加这把，另加固定 1 小时换号锁）、渠道参数 / 上下文不兼容、图片能力失败</td>
                        </tr>
                        <tr class="row-acct">
                            <td>429 真限流（风控 / 频率限制，非额度耗尽）</td>
                            <td>{{ eff.lockScope === 'channelEgress' ? '该号 + 同渠道同出口' : '该号' }}</td>
                            <td class="num">上游给了可信恢复时间（reset_at / retry_after / Retry-After 响应头，24 小时内）就按它冷却、只保 60 秒下限（网关对没给时间的 429 自己兜底 60 秒）；没给才 {{ eff.acctCd }} 秒 ±20% 抖动；同一个渠道（族）在最近 {{ Math.round(eff.escalateWindow / 60) }} 分钟内累计撞满 {{ eff.escalateCount }} 次且涉及至少 {{ eff.escalateAccounts }} 个不同账号，升级成锁 {{ fmtDuration(eff.escalateBlock * 1000) }}；同一个号自己撞满 {{ eff.escalateSameAccountCount }} 次也升级（两项配 0 = 各自关闭；升级次数配 0 = 整条规则关闭；族内可服务号数少于账号门槛时门槛按实际可服务号数收敛）</td>
                            <td>{{ eff.lockScope === 'channelEgress' ? '锁「渠道 + 出口」：同一出口上的号一起歇，同渠道别的出口照常接单（上游按出口 IP 判风控，换个出口再试上游可能就放行）；' : '只锁该号；' }}失败换号锁 {{ eff.failLock }} 秒同时生效，锁期内不换号，本单与后续请求只能换其他渠道；抖动避免多个号同一秒一起解禁；多个号一起撞说明上游结构性不够用（换号也只是换个号撞同一堵墙），才锁久一点；单个号偶发限流只按上游给的时间冷却</td>
                        </tr>
                        <tr class="row-acct">
                            <td>额度耗尽（429 / 402 / 403 / 400 的余额或积分用尽，如 insufficient_quota、积分不足、额度不足；渠道专属规则优先）</td>
                            <td>该号</td>
                            <td class="num">上游给了可信恢复时间（reset_at / retry_after / Retry-After 响应头，24 小时内）就按它冷却、只保 60 秒下限（不抖动）；没给才 {{ eff.acctCd }} 秒 ±20% 抖动（402 同样保 60 秒下限）</td>
                            <td>只冷却该号：<b>不加失败换号锁</b>、不退避渠道、<b>不计入 429 升级</b>（额度是号自己的账，同渠道其它号还有钱），本单换号 / 换渠道重试</td>
                        </tr>
                        <tr class="row-acct">
                            <td>403 永久失效（没有有效套餐 / 凭证无效 / 封禁）</td>
                            <td>该号</td>
                            <td class="num">隔离 {{ fmtDuration(eff.permanentCd * 1000) }}</td>
                            <td>只该号；需要人工去处理账号本身</td>
                        </tr>
                        <tr class="row-acct">
                            <td>403 特性限制（仅支持单轮 / 不支持工具）</td>
                            <td>不歇号，只打标记</td>
                            <td class="num">标记 {{ fmtDuration(eff.featureBlock * 1000) }}</td>
                            <td>带工具的请求跳过这个号，不带工具的照常用；本单换渠道重试（错误不回客户端）</td>
                        </tr>
                        <tr class="row-acct">
                            <td>号×模型不可用（这个号没提供 / 没权限用这个模型，如豆包工作、Trae「当前账号未提供所选模型」、百度搭子 model_access_denied）</td>
                            <td>只排除该「账号 × 模型」组合</td>
                            <td class="num">{{ fmtDuration(eff.accountModelExclude * 1000) }}</td>
                            <td>按错误码判、不限状态码（400 / 403 / 502 都收）；不锁整号（该号其他模型照常）、不退避渠道；本单先在同渠道换号，号穷尽后选路自然换到别的渠道；错误不再原样回客户端</td>
                        </tr>
                        <tr class="row-acct">
                            <td>403 区域限制（这个模型在这个地区不给用）</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">{{ fmtDuration(eff.regionBlock * 1000) }}</td>
                            <td>不锁号（同渠道换号出口地区一样，锁了也没用），只关这个渠道上的这个模型；本单换渠道重试，后续请求直接跳过它</td>
                        </tr>
                        <tr class="row-acct">
                            <td>403 上游繁忙（系统繁忙 / 使用人数较多 / 请稍后重试 / overloaded）</td>
                            <td>该号</td>
                            <td class="num">{{ eff.acctCd }} 秒 ±20% 抖动</td>
                            <td>冷却该号；失败换号锁 {{ eff.failLock }} 秒同时生效，本单换渠道重试；不当凭证失效长锁</td>
                        </tr>
                        <tr class="row-chan">
                            <td>流式首帧就是上游错误帧（命中渠道专属规则按规则处置；其余上游过载 / 服务繁忙，如「Built-in model service is currently overloaded」）</td>
                            <td>整条渠道（过载）/ 条目（渠道规则）</td>
                            <td class="num">{{ eff.backoff }} 秒（过载）；渠道规则按「渠道专属失败」页</td>
                            <td>首块就到、客户端还没收到任何字节：不锁号，直接换渠道重试（最多 {{ eff.attempts }} 次转发）；命中渠道规则的按规则处置（如 AMD Token Factory 模型容量满只排除该条目）；同块已带正文或半行 JSON 不在此列，照常透传、流结束后按流内错误帧处置</td>
                        </tr>
                        <tr class="row-acct">
                            <td>401 上游凭证失效</td>
                            <td>该号（共享凭证再加条目）</td>
                            <td class="num">{{ eff.hardCd }} 秒</td>
                            <td>锁该号，本单换渠道重试；错误体 credential_scope 为 provider / model（共享凭证）时，同时排除该「渠道 × 模型」条目 {{ eff.hardCd }} 秒，别让后续请求烧同渠道其他号；网关自身 Key 失效的 401 不重试，原样回客户端</td>
                        </tr>
                        <tr class="row-acct">
                            <td>其他 403（被拒，未命中上方额度 / 区域 / 特性 / 繁忙 / 号×模型等规则）</td>
                            <td>该号</td>
                            <td class="num">{{ eff.hardCd }} 秒</td>
                            <td>只锁该号，错误原样回客户端（不重试）；失败换号锁 {{ eff.failLock }} 秒照加，后续请求只能换其他渠道；命中渠道规则的 403（LobsterAI 40302 / CodeArts 内容审核拒答）按「渠道专属失败」页处理</td>
                        </tr>
                        <tr class="row-none">
                            <td>400 / 404（未命中渠道规则，且未命中额度耗尽码或文案）</td>
                            <td>—</td>
                            <td class="num">—</td>
                            <td>不重试、不冷却账号，<b>也不加失败换号锁</b>（纯客户端错误不罚渠道），把上游状态码原样回给客户端；命中额度耗尽的 400 走上方「额度耗尽」行；命中渠道规则（LobsterAI 40301 / loomy / tabbit / codearts）的 4xx 按「渠道专属失败」页处理</td>
                        </tr>
                        <tr class="row-chan">
                            <td>route_empty 且能力未声明</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">{{ fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000) }}</td>
                            <td>不重试；换渠道也一样，得先去补模型的能力声明</td>
                        </tr>
                        <tr class="row-chan">
                            <td>route_empty 其它原因</td>
                            <td>该「渠道 × 模型」条目</td>
                            <td class="num">{{ fmtDuration(eff.routeEmptyRetry * 1000) }}</td>
                            <td>只挡这一条，同渠道其它模型照常；本单换渠道重试</td>
                        </tr>
                        <tr class="row-chan">
                            <td>网关 503「所有启用中的账号都被限制器拦下」</td>
                            <td>换号锁（不锁号）</td>
                            <td class="num">至少 {{ fmtDuration(FIXED_FAILURE_SEC.blockedSwitchLockSec * 1000) }}（固定）</td>
                            <td>网关限制器把组内账号全跳过了（余额不足 / Token 周期用量超限）：不锁号、不退避整条渠道、不排除条目、不加失败换号锁；换号锁至少 1 小时（只加不缩），本单换渠道重试</td>
                        </tr>
                        <tr class="row-acct">
                            <td>单号组还没对账出来</td>
                            <td>该号</td>
                            <td class="num">{{ fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000) }}（固定）</td>
                            <td>只锁该号；失败换号锁 {{ eff.failLock }} 秒同时生效，本单换渠道重试</td>
                        </tr>
                        <tr class="row-chan">
                            <td>5xx（上游出错）</td>
                            <td>整渠道</td>
                            <td class="num">{{ eff.backoff }} 秒</td>
                            <td>渠道里所有号</td>
                        </tr>
                        <tr class="row-chan">
                            <td>连不上上游</td>
                            <td>整渠道</td>
                            <td class="num">{{ eff.backoff }} 秒</td>
                            <td>渠道里所有号</td>
                        </tr>
                        <tr class="row-chan">
                            <td>上游返回非 JSON</td>
                            <td>整渠道</td>
                            <td class="num">{{ eff.backoff }} 秒</td>
                            <td>渠道里所有号</td>
                        </tr>
                        <tr class="row-chan">
                            <td>响应慢（超过 {{ eff.slowSec }} 秒没首块）</td>
                            <td>整渠道 + 该号</td>
                            <td class="num">渠道 {{ eff.slowBackoff }} 秒 / 号 {{ eff.slowAcctCd }} 秒</td>
                            <td>锁整渠道，同时换掉当前号；本单换渠道重试</td>
                        </tr>
                        <tr class="row-none">
                            <td>客户端先断开</td>
                            <td>—</td>
                            <td class="num">—</td>
                            <td>本次直接结束，不重试不冷却</td>
                        </tr>
                        <tr class="row-chan">
                            <td>流式传输中断（已开始输出）</td>
                            <td>条目 / 渠道</td>
                            <td class="num">按帧内文案</td>
                            <td>客户端已经收到内容、换不了渠道：本次结束、不重试；流内的上游错误帧先按帧内文案匹配渠道专属规则（如 AMD Token Factory 模型容量满 → 只排除该「渠道 × 模型」条目），未命中按连接层记一次失败并退避该渠道；同时释放会话绑定，下一单重新选路改绑（上面「首帧就是错误帧」那行会在写回前换渠道重试，不在此列）</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-notice info">
                    渠道专属失败（LobsterAI / Loomy / Trae / Tabbit / CodeArts / OfficeAce / qwenwork / AMD Token Factory / Zcode2API / WorkBuddy2API 模型级限流）的识别条件、锁定时长与影响面，见「渠道专属失败」页；本页只讲通用分级。
                </div>
                <div class="plan-sw-cap">重试与兜底</div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-case" />
                        <col class="c-rule" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>情况</th>
                            <th>规矩</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>只重试这些</td>
                            <td>429（含 429 额度耗尽）/ 402 / 403·400 额度耗尽 / 5xx / 连不上 / 超时 / 慢首字 / 403 上游繁忙 / 上游过载（流式首帧错误帧）/ 401 上游凭证失效 / 403 特性限制 / 号×模型不可用 / 网关 503「所有启用中的账号都被限制器拦下」；渠道专属（Loomy / Tabbit / Trae / LobsterAI / CodeArts / AMD Token Factory / WorkBuddy2API 模型级限流）见「渠道专属失败」页；未命中渠道规则与额度规则的 400、未识别 403（凭证）、网关自身 Key 失效的 401、能力未声明不重试，直接把上游状态码回给客户端</td>
                        </tr>
                        <tr>
                            <td>渠道专属失败</td>
                            <td>LobsterAI 40301 / 40302 / Loomy 4xx / Trae 传输失败 / Tabbit 工具预算 / CodeArts 请求体 10 MiB 上限 / OfficeAce AppKey 失效 / qwenwork 上游拒绝 / AMD Token Factory 模型容量满 / Zcode2API 模型不可用 / WorkBuddy2API 模型级限流（429 + 6004，只排除该号 × 该模型到 reset 时刻）的识别条件与锁定时长，见「渠道专属失败」页；本页只列通用分级</td>
                        </tr>
                        <tr>
                            <td>同渠道失败</td>
                            <td>5xx / 连不上 / 非 JSON：整渠道退避，本单必然换渠道；上游过载（流式首帧错误帧）：整渠道短退避、不锁号，本单换渠道重试；429 真限流 / 401 上游凭证失效：锁该号，失败换号锁 {{ eff.failLock }} 秒同时生效，锁期内同渠道不换号，本单重试与后续请求都换其他渠道（401 共享凭证还会排除条目）；额度耗尽类（429 / 402 / 403 / 400）：只冷却该号，<b>不加失败换号锁</b>、不退避渠道，本单换号 / 换渠道重试；403 特性限制：不锁号只打工具标记，失败换号锁照加，本单换渠道重试；号×模型不可用：不锁号只排除该「账号 × 模型」组合，也不加失败换号锁 —— 本单先在同渠道换号，号穷尽后选路自然换到别的渠道；未识别 403：锁该号但不重试，错误原样回客户端，后续请求换其他渠道</td>
                        </tr>
                        <tr>
                            <td>上游慢</td>
                            <td>超过 {{ eff.slowSec }} 秒没首块 / 完整响应：中断本次，锁渠道 {{ eff.slowBackoff }} 秒、锁号 {{ eff.slowAcctCd }} 秒，换渠道重试；已开始输出的流不中断</td>
                        </tr>
                        <tr>
                            <td>并发被抢</td>
                            <td>选好渠道去抢并发名额没抢到：回排队队尾（先进先出）等下一次，不计入重试次数；不排队策略或已到排队上限直接回 429。换号抢锁抢不到：等 20 毫秒重选，连续 50 次抢不到回 429</td>
                        </tr>
                        <tr>
                            <td>重试预算</td>
                            <td>最近 {{ eff.retryWindow }} 秒内重试数不超过总请求数的 {{ Math.round(eff.retryRatio * 100) }}%，超了直接回 429 并带 Retry-After，避免上游抖动时把负载放大</td>
                        </tr>
                        <tr>
                            <td>重试上限</td>
                            <td>一次请求最多转发 {{ eff.attempts }} 次，全失败回 502「上游转发失败」</td>
                        </tr>
                        <tr>
                            <td>没渠道可接</td>
                            <td>{{ overflowLine }}；排队时按先来后到，渠道一空出来立刻唤醒队首，排队人数超过上限直接 429</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">成功 → 写回客户端（流式直通）</span>
                    <span class="sw-chip warn">失败 → 重新选路重试，最多 {{ eff.attempts }} 次转发</span>
                    <span class="sw-chip info">惩罚类失败渠道 → 换号锁 {{ eff.failLock }} 秒，只能换其他渠道（额度耗尽与纯客户端错误不加；号×模型不可用不加且先在同渠道换号）</span>
                    <span class="sw-chip muted">未命中渠道规则的不可重试错误 → 原样回客户端</span>
                    <span class="sw-chip danger">全失败 → 502</span>
                    <span class="sw-chip info">没渠道可接 → {{ overflowLine }}</span>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 第 5 环：通用失败分级表（白卡 / 左 2px 语义条 / 轻底说明，只在本页生效）── */

.plan-sw-flow {
    padding: 12px 14px 14px;
}

.plan-sw-card {
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.plan-sw-head {
    padding: 14px 16px 10px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f8faff 100%);
}

.plan-sw-title {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

/* 环序号：卡头左侧的小圆章 */
.plan-sw-step {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    flex: 0 0 20px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #eef2ff 0%, #e3e9ff 100%);
    color: #4338ca;
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-sw-sub {
    margin-top: 4px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.plan-sw-legend {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0 16px 10px;
}

.plan-sw-exit-label {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}

.plan-table {
    width: 100%;
    table-layout: fixed;
}

.plan-table th {
    position: static;
    height: 34px;
    padding: 0 12px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
}

.plan-table.plan-switch-table td {
    height: 40px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.6;
    vertical-align: middle;
    overflow-wrap: anywhere;
    white-space: pre-line;
}

.plan-table tbody tr:hover td {
    background: #f3f7ff;
}

.plan-table tbody tr:last-child td {
    border-bottom: 0;
}

.plan-table.plan-switch-table td:first-child {
    color: var(--text);
    font-weight: 500;
}

.plan-table.plan-switch-table td.num {
    font-variant-numeric: tabular-nums;
}

/* 行语义只留左 2px 色条：红 = 歇该号，橙 = 歇整渠道，灰 = 不重试不冷却 */
.plan-switch-table tr.row-acct td {
    background: transparent;
}

.plan-switch-table tr.row-chan td {
    background: transparent;
}

.plan-switch-table tr.row-acct:hover td,
.plan-switch-table tr.row-chan:hover td,
.plan-switch-table tr.row-none:hover td {
    background: #f3f7ff;
}

.plan-switch-table tr.row-acct td:first-child {
    box-shadow: inset 2px 0 0 #f87171;
}

.plan-switch-table tr.row-chan td:first-child {
    box-shadow: inset 2px 0 0 #fbbf24;
}

.plan-switch-table tr.row-none td:first-child {
    box-shadow: inset 2px 0 0 var(--line-strong);
}

.plan-switch-table tr.row-none td {
    color: var(--faint);
}

/* 页内说明与分节标题：浅蓝底说明卡，分节标题带品牌小色条 */
.plan-notice.info {
    margin: 12px 16px;
    padding: 9px 12px;
    border: 1px solid #dbe9fb;
    border-left: 3px solid var(--info);
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #f7fbff 0%, #eef7ff 100%);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.7;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-sw-cap {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 12px 16px 6px;
    border-top: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.045) 0%, rgba(79, 70, 229, 0) 62%);
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
}

.plan-sw-cap::before {
    content: "";
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 2px;
    background: linear-gradient(180deg, #7c7cf6 0%, #4f46e5 100%);
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.10);
}

.plan-sw-exit {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 10px 16px 12px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
}

/* 出口与行色标签：细胶囊 + 小圆点，不用大色块 */
.sw-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: nowrap;
}

.sw-chip::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
    opacity: 0.75;
}

.sw-chip.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #fbfefc 0%, #f0fbf5 100%);
    color: #047857;
}

.sw-chip.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff7e3 100%);
    color: #b45309;
}

.sw-chip.danger {
    border-color: #fecaca;
    background: linear-gradient(180deg, #fffafa 0%, #fff1f1 100%);
    color: #b91c1c;
}

.sw-chip.info {
    border-color: #bfdbfe;
    background: linear-gradient(180deg, #fafcff 0%, #eff6ff 100%);
    color: #1d4ed8;
}

.sw-chip.muted {
    border-color: var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
}
</style>
