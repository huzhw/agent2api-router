<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';

/**
 * 换号规则 · 第 4 环「定号换号」：活跃号直连优先，换号是渠道内最后手段。
 * 三档选号 + 换号两段式（拿锁 → 换 → 再锁）。
 */
const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="4"
        lead="第 4 环 · 定号换号：渠道内直连优先，换号最后"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card hero" :title="stageTitles.stage4">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title"><span class="plan-sw-step">4</span>定号：渠道内直连优先，换号最后<span class="plan-sw-hero-badge">本页主角</span></div>
                        <div class="plan-sw-sub">渠道选定后先用活跃号；接不了才激活 / 换号，换号是渠道内的最后手段</div>
                    </div>
                </div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-gear" />
                        <col class="c-name" />
                        <col class="c-when" />
                        <col class="c-lock" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>档</th>
                            <th>这一步叫</th>
                            <th>什么时候走</th>
                            <th>上锁吗</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td><span class="plan-tier">0</span></td>
                            <td>活跃号直连</td>
                            <td>渠道有活跃号，且它能接这个请求（只在活跃号能服务的模型条目里挑）</td>
                            <td>不重新上锁，但会续期：剩余锁窗不足 {{ eff.lockRefreshWithin }} 秒就补到 {{ eff.lockRefreshTo }} 秒（渠道一直在正常接请求，就不该被换号）</td>
                        </tr>
                        <tr>
                            <td><span class="plan-tier">1</span></td>
                            <td>首次激活</td>
                            <td>渠道还没有活跃号，第一次给它定号</td>
                            <td>上锁 {{ eff.lock }} 秒，防刚定就被切走</td>
                        </tr>
                        <tr class="row-last">
                            <td><span class="plan-tier">2</span></td>
                            <td>换号（最后手段）</td>
                            <td>活跃号接不了这个请求，且渠道进行中清零、换号锁空闲</td>
                            <td>换完上锁 {{ eff.lock }} 秒；零额度 / 限制器拦下导致的换号锁至少 1 小时</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-cap">换号两段式（最后手段才走）：拿锁 → 换 → 再锁，全程互斥，防两个请求同时换。<b>换号锁优先级最高</b>：余额区间限制、单号日上限、限制器拦截等任何原因都不绕锁；锁期内旧号不可用则本渠道暂不接单、请求走其它可用渠道，锁到期才换号。零额度（余额 / 积分归 0）或网关限制器拦下导致的换号，换号锁至少 1 小时（配置更长时不缩短）</div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-case" />
                        <col class="c-rule" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>步骤</th>
                            <th>规矩</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>① 拿锁</td>
                            <td>没在换号 + 锁空闲 + 进行中清零，缺一拿不到（任何原因都不能绕过换号锁）</td>
                        </tr>
                        <tr>
                            <td>② 换</td>
                            <td>按选号策略挑下一个过检查的号（游标轮换 / 到期优先；到期优先时积分最快到期且还有剩余的号排前面，没有到期读数的垫后），挑之前再核 8 项检查（单号组不重核；检查项可能刚变）</td>
                        </tr>
                        <tr>
                            <td>③ 再锁</td>
                            <td>换完再锁 {{ eff.lock }} 秒（零额度 / 网关限制器拦下导致的换号锁至少 1 小时），这个渠道短时间内不再换号；首次激活上同样的锁；之后每接一次请求，剩余锁窗不足 {{ eff.lockRefreshWithin }} 秒就补到 {{ eff.lockRefreshTo }} 秒</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">档 0 直连 / 档 1 激活 → 直接转发</span>
                    <span class="sw-chip warn">档 2 换号 → 拿锁换号再上锁</span>
                    <span class="sw-chip danger">号全不中 → 整个请求重选</span>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 第 4 环：三档选号 + 换号两段式（白卡 / 细胶囊档位，只在本页生效）── */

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

/* 本页主角：只靠一道淡靛描边与更亮的顶部高光区分，不铺底色 */
.plan-sw-card.hero {
    border-color: #d5d9f7;
    background: linear-gradient(180deg, #fdfdff 0%, #fafbff 52%, #f6f8ff 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 0 0 1px rgba(238, 242, 255, 0.9),
        0 20px 40px -30px rgba(79, 70, 229, 0.34);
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

.plan-sw-hero-badge {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: var(--brand-soft);
    color: var(--brand);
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

.plan-table td:nth-child(2) {
    color: var(--text);
    font-weight: 500;
}

/* 档位号：细边小圆胶囊；换号档（最后手段）转琥珀 */
.plan-tier {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 1px solid #d5dce9;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #f3f6fd 100%);
    color: #4338ca;
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 换号档（最后手段）：左 2px 琥珀色条，不整行铺色 */
.plan-table tr.row-last td:first-child {
    box-shadow: inset 2px 0 0 #f59e0b;
}

.plan-table tr.row-last .plan-tier {
    border-color: #fcd34d;
    background: linear-gradient(180deg, #fffbeb 0%, #fff2d6 100%);
    color: #b45309;
}

/* 两段式小节标题 */
.plan-sw-cap {
    margin: 0;
    padding: 12px 16px 6px;
    border-top: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.045) 0%, rgba(79, 70, 229, 0) 62%);
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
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
</style>
