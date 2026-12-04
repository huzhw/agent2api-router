<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';
import { FIXED_FAILURE_SEC, GROUP_SNAPSHOT_STALE_SEC } from '../../../../shared/failureDurations.js';

/**
 * 换号规则 · 第 2 环「渠道候选」：10 关门禁 + 单号 11 项检查。
 * 1–4、9–10 关淘汰模型条目，5–8 关淘汰整条渠道。
 */
const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="2"
        lead="第 2 环 · 渠道候选：10 关全过才有票"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage2">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">渠道候选：10 关全过才有票</div>
                        <div class="plan-sw-sub">1–4、9–10 关淘汰模型条目 · 5–8 关淘汰整条渠道</div>
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">有票的渠道 → 进第 3 环</span>
                    <span class="sw-chip danger">任一关不过 → 条目 / 整渠道出局</span>
                    <span class="sw-chip info">全场没票 → 第 5 环的排队 / 429 兜底</span>
                </div>
                <table class="plan-table plan-switch-table">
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
                        <tr>
                            <td>1</td>
                            <td>档位够</td>
                            <td>模型池号（人工指定优先，没指定按能力自动定档）≥ 这个请求要的档；档位装不下时不卡这关</td>
                            <td>淘汰该模型条目</td>
                        </tr>
                        <tr>
                            <td>2</td>
                            <td>没停用</td>
                            <td>「模型清单明细」里这个模型不是「已停用」（目录还没同步时放行）</td>
                            <td>淘汰该模型条目</td>
                        </tr>
                        <tr>
                            <td>3</td>
                            <td>条目没被排除</td>
                            <td>不在「route_empty 后临时排除」期（能力未声明 {{ fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000) }}，其它原因 {{ fmtDuration(eff.routeEmptyRetry * 1000) }}）；每百万 token 价没超上限</td>
                            <td>淘汰该模型条目（同渠道其它模型照常）</td>
                        </tr>
                        <tr>
                            <td>4</td>
                            <td>有号可用</td>
                            <td>该「渠道×模型」下至少 1 个账号过 11 项检查（拆开看在下面）</td>
                            <td>淘汰该模型条目；条目全灭 → 渠道没票</td>
                        </tr>
                        <tr>
                            <td>5</td>
                            <td>并发没满</td>
                            <td>渠道进行中 &lt; {{ eff.maxInFlight }}（跨池跨模型合计）</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr>
                            <td>6</td>
                            <td>没在换号</td>
                            <td>渠道此刻没有换号在进行（换号互斥）</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr>
                            <td>7</td>
                            <td>渠道没冷却</td>
                            <td>5xx / 连不上上游 / 返回非 JSON 的退避（{{ eff.backoff }} 秒）已到期</td>
                            <td>整渠道出局</td>
                        </tr>
                        <tr>
                            <td>8</td>
                            <td>换号档放行</td>
                            <td>三选一：活跃号能接这个请求 / 渠道还没活跃号 / 进行中清零且换号锁空闲</td>
                            <td>整渠道出局（活跃号接不了这个请求且进行中没清零时，宁可整渠道不接，也不硬换号）</td>
                        </tr>
                        <tr>
                            <td>9</td>
                            <td>视觉够（只挡带图请求）</td>
                            <td>人工三态（跟随目录 / 有 / 无）优先于目录声明；运行时图片屏蔽（<code>novis</code>）始终优先；「能力补录」页可改人工值</td>
                            <td>淘汰该模型条目（纯文本请求不看这关）</td>
                        </tr>
                        <tr>
                            <td>10</td>
                            <td>上下文够</td>
                            <td>请求估算 ≤ min(目录声明, 人工上限 <code>contextLimits</code>, 自动上限 <code>ctxcap</code>)；超了跳过该条目</td>
                            <td>淘汰该模型条目（小请求照常）</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-cap">第 4 关拆开看：账号上岗前过 11 项检查（10 项账号检查 + 单号组就绪）· 一项不过该号就被过滤掉，条目里还有别的号就继续</div>
                <div class="plan-sw-more">
                <table class="plan-table plan-switch-table">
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
                            <td>网关同步快照里这个号不在冷却</td>
                            <td>上游报额度打满，网关先把它歇了</td>
                        </tr>
                        <tr>
                            <td>⑦ 本侧冷却</td>
                            <td>路由器自己记的冷却到期了（时长看第 5 环分级表）</td>
                            <td>转发撞了 429 / 401·403 / 400 被记冷却（403 上游繁忙记软冷却并重试）</td>
                        </tr>
                        <tr>
                            <td>⑧ 没被限制</td>
                            <td>没被网关标受限、余额没低于阈值</td>
                            <td>网关 listLimited / 余额低于阈值（停用、重登、过期在前面的门已拦）</td>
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
                            <td>这个号没被标「没这个模型的权限」</td>
                            <td>上游报过「该号没这个模型的权限」（如豆包工作），只挡这个号在这个模型上的服务，同号其他模型照常用</td>
                        </tr>
                    </tbody>
                </table>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>
