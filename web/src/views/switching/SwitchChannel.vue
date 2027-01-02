<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';
import { FIXED_FAILURE_SEC, GROUP_SNAPSHOT_STALE_SEC } from '../../../../shared/failureDurations.js';

/**
 * 换号规则 · 第 2 环「渠道候选」：11 关门禁 + 单号 11 项检查。
 * 1–4、9–11 关淘汰模型条目，5–8 关淘汰整条渠道。
 */
const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="2"
        lead="第 2 环 · 渠道候选：11 关全过才有票"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage2">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title"><span class="plan-sw-step">2</span>渠道候选：11 关全过才有票</div>
                        <div class="plan-sw-sub">1–4、9–11 关淘汰模型条目 · 5–8 关淘汰整条渠道</div>
                    </div>
                </div>
                <div class="plan-sw-legend">
                    <span class="plan-sw-exit-label">行色</span>
                    <span class="sw-chip info">淘汰该模型条目</span>
                    <span class="sw-chip warn">淘汰整条渠道</span>
                </div>
                <table class="plan-table plan-switch-table gate-table">
                    <colgroup>
                        <col class="c-gear" />
                        <col class="c-gate" />
                        <col class="c-check" />
                        <col class="c-why" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>关</th>
                            <th>查什么</th>
                            <th>怎么查</th>
                            <th>不过的结局</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr class="row-entry">
                            <td><span class="gate-no">1</span></td>
                            <td>档位够</td>
                            <td>模型池号（人工指定优先，没指定按能力自动定档）≥ 这个请求要的档；档位装不下时不卡这关</td>
                            <td>淘汰该模型条目</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">2</span></td>
                            <td>没停用</td>
                            <td>「模型清单」里这个模型不是「已停用」（目录还没同步时放行）</td>
                            <td>淘汰该模型条目</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">3</span></td>
                            <td>条目没被排除</td>
                            <td>不在「route_empty 后临时排除」期（能力未声明 {{ fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000) }}，其它原因 {{ fmtDuration(eff.routeEmptyRetry * 1000) }}）；每百万 token 价没超上限</td>
                            <td>淘汰该模型条目（同渠道其它模型照常）</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">4</span></td>
                            <td>有号可用</td>
                            <td>该「渠道×模型」下至少 1 个账号过 11 项检查（拆开看在下面）</td>
                            <td>淘汰该模型条目；条目全灭 → 渠道没票</td>
                        </tr>
                        <tr class="row-channel">
                            <td><span class="gate-no">5</span></td>
                            <td>并发没满</td>
                            <td>渠道进行中 &lt; {{ eff.maxInFlight }}（跨池跨模型合计）</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr class="row-channel">
                            <td><span class="gate-no">6</span></td>
                            <td>没在换号</td>
                            <td>渠道此刻没有换号在进行（换号互斥）</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr class="row-channel">
                            <td><span class="gate-no">7</span></td>
                            <td>渠道没冷却</td>
                            <td>5xx / 连不上上游 / 返回非 JSON 的退避（{{ eff.backoff }} 秒）已到期</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr class="row-channel">
                            <td><span class="gate-no">8</span></td>
                            <td>换号档放行</td>
                            <td>三选一：活跃号能接这个请求 / 渠道还没活跃号 / 进行中清零且换号锁空闲</td>
                            <td>整渠道出局（活跃号接不了这个请求且进行中没清零时，宁可整渠道不接，也不硬换号）</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">9</span></td>
                            <td>视觉够（只挡带图请求）</td>
                            <td>人工三态（跟随目录 / 有 / 无）优先于目录声明；运行时图片屏蔽（<code>novis</code>）始终优先；「能力补录」页可改人工值</td>
                            <td>淘汰该模型条目（纯文本请求不看这关）</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">10</span></td>
                            <td>工具够（只挡带工具请求）</td>
                            <td>人工三态（跟随目录 / 支持 / 不支持）优先于目录声明；目录标「不支持工具调用」的条目跳过；账号被上游标过「不支持工具」的逐号过滤（见下面第 ⑨ 项）</td>
                            <td>淘汰该模型条目（不带工具的请求不看这关）</td>
                        </tr>
                        <tr class="row-entry">
                            <td><span class="gate-no">11</span></td>
                            <td>上下文够</td>
                            <td>请求估算 ≤ min(目录声明, 人工上限 <code>contextLimits</code>, 自动上限 <code>ctxcap</code>)；超了跳过该条目</td>
                            <td>淘汰该模型条目（小请求照常）</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-section">
                    <span class="plan-sw-section-title">第 4 关拆开看：账号上岗前过 11 项检查</span>
                    <span class="plan-sw-section-sub">11 项账号检查（含单号组就绪、号×模型权限） · 一项不过该号就被过滤掉，条目里还有别的号就继续</span>
                </div>
                <table class="plan-table plan-switch-table check-table">
                    <colgroup>
                        <col class="c-gate" />
                        <col class="c-check" />
                        <col class="c-why" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>检查项</th>
                            <th>查什么</th>
                            <th>不过的常见原因</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>① 存在</td>
                            <td>账号还在名单里</td>
                            <td>号被删了</td>
                        </tr>
                        <tr>
                            <td>② 启用</td>
                            <td>没被停用</td>
                            <td>手动停用</td>
                        </tr>
                        <tr>
                            <td>③ 凭证</td>
                            <td>有可用凭据</td>
                            <td>凭据缺失</td>
                        </tr>
                        <tr>
                            <td>④ 重登</td>
                            <td>没要求重新登录</td>
                            <td>登录态失效要重登</td>
                        </tr>
                        <tr>
                            <td>⑤ 过期</td>
                            <td>到期时间没到</td>
                            <td>号到期</td>
                        </tr>
                        <tr>
                            <td>⑥ 网关侧冷却</td>
                            <td>网关同步快照里这个号没有账号级冷却（routingCooldowns/@account / providerCooldown / upstreamCooldownUntil）</td>
                            <td>上游报额度打满，网关按账号级把它歇了；模型级限流不在这里，按「号 × 模型」单独挡</td>
                        </tr>
                        <tr>
                            <td>⑦ 本侧冷却</td>
                            <td>路由器自己记的冷却到期了（时长看第 5 环分级表）</td>
                            <td>转发撞了 429 / 401·403 / 400 被记冷却（403 上游繁忙记软冷却并重试）</td>
                        </tr>
                        <tr>
                            <td>⑧ 没被限制</td>
                            <td>没被账号级限制器拦下、余额没低于阈值（余额读数 ≤ 0 且读数新鲜也算拦下）</td>
                            <td>账号级限制器命中 / 余额低于阈值 / 余额归零；网关 listLimited 是含模型级限流的粗汇总，不用于整号门卫（停用、重登、过期在前面的门已拦）</td>
                        </tr>
                        <tr>
                            <td>⑨ 工具特性</td>
                            <td>带工具的请求：这个号没被标「不支持工具调用」</td>
                            <td>上游报过「仅支持单轮 / 不支持工具」，只挡带工具的请求，整号照常用；撞上时本单换渠道重试</td>
                        </tr>
                        <tr>
                            <td>⑩ 单号组就绪</td>
                            <td>「渠道×模型×账号」的组在网关侧已建好</td>
                            <td>组还没对账出来（快照超 {{ fmtDuration(GROUP_SNAPSHOT_STALE_SEC * 1000) }} 则放行，转发时 {{ fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000) }} 短冷却兜底）</td>
                        </tr>
                        <tr>
                            <td>⑪ 号×模型权限</td>
                            <td>这个号没被标「没这个模型的权限」；也没被网关限制器按模型拦下；也没被网关按模型限流（rateLimits[模型]）</td>
                            <td>上游报过「该号没这个模型的权限」（如豆包工作），或网关限制器只对这一个模型命中（如 GLM-5.3-Flash 额度用尽、GLM-5.4 照常），或网关模型级限流（如 WorkBuddy 6004 只限一个号的一个模型）—— 都只挡这个号在这个模型上的服务，同号其他模型照常用</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">有票的渠道 → 进第 3 环</span>
                    <span class="sw-chip danger">任一关不过 → 条目 / 整渠道出局</span>
                    <span class="sw-chip info">全场没票 → 第 5 环的排队 / 429 兜底</span>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 第 2 环：11 关门禁 + 11 项账号检查（白卡 / 左 2px 语义条，只在本页生效）── */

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

/* 行色图例：与失败页同一套口径，先讲清两种结局再读表 */
.plan-sw-legend {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 0 16px 10px;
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

/* 关卡序号：细边小圆胶囊；条目关与渠道关分开着色 */
.gate-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #f3f6fd 100%);
    color: var(--text-soft);
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 淘汰条目（蓝）与淘汰整条渠道（琥珀）：图例与序号同色，扫表不用来回看文字 */
.gate-table tbody tr.row-entry .gate-no {
    border-color: #bfdbfe;
    background: linear-gradient(180deg, #eff6ff 0%, #e0efff 100%);
    color: #1d4ed8;
}

.gate-table tbody tr.row-channel .gate-no {
    border-color: #fcd34d;
    background: linear-gradient(180deg, #fffbeb 0%, #fff2d6 100%);
    color: #b45309;
}

/* 行语义：浅蓝 = 淘汰模型条目，浅黄 = 淘汰整条渠道（只在首列画 2px 色条） */
.gate-table tbody tr.row-entry td:first-child {
    box-shadow: inset 2px 0 0 #93c5fd;
}

.gate-table tbody tr.row-channel td:first-child {
    box-shadow: inset 2px 0 0 #fcd34d;
}

.check-table td:first-child {
    white-space: nowrap;
}

/* 两段表之间的分节说明：浅品牌底 + 左色条，像一张小标题卡 */
.plan-sw-section {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 10px;
    padding: 12px 16px 8px;
    border-top: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.055) 0%, rgba(79, 70, 229, 0) 68%);
}

.plan-sw-section-title {
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
}

.plan-sw-section-sub {
    color: var(--muted);
    font-size: 11.5px;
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

.plan-sw-exit-label {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: var(--panel);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}

/* 出口标签：细胶囊 + 小圆点 */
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

.sw-chip.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff7e3 100%);
    color: #b45309;
}

code {
    padding: 1px 5px;
    border: 1px solid #e2e7f1;
    border-radius: 4px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11.5px;
}
</style>
