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
                        <div class="plan-sw-title">定号：渠道内直连优先，换号最后<span class="plan-sw-hero-badge">本页主角</span></div>
                        <div class="plan-sw-sub">渠道选定后先用活跃号；接不了才激活 / 换号，换号是渠道内的最后手段</div>
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">档 0 直连 / 档 1 激活 → 直接转发</span>
                    <span class="sw-chip warn">档 2 换号 → 拿锁换号再上锁</span>
                    <span class="sw-chip danger">号全不中 → 整个请求重选</span>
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
                            <td>不上锁</td>
                        </tr>
                        <tr>
                            <td><span class="plan-tier">1</span></td>
                            <td>首次激活</td>
                            <td>渠道还没有活跃号，第一次给它定号</td>
                            <td>上锁 {{ eff.lock }} 秒，防刚定就被切走</td>
                        </tr>
                        <tr>
                            <td><span class="plan-tier">2</span></td>
                            <td>换号（最后手段）</td>
                            <td>活跃号接不了这个请求，且渠道进行中清零、换号锁空闲</td>
                            <td>换完上锁 {{ eff.lock }} 秒</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-cap">换号两段式（最后手段才走）：拿锁 → 换 → 再锁，全程互斥，防两个请求同时换</div>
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
                            <td>没在换号 + 锁空闲 + 进行中清零，缺一拿不到</td>
                        </tr>
                        <tr>
                            <td>② 换</td>
                            <td>从轮换游标位置起挑下一个过检查的号，挑之前再核 8 项检查（单号组不重核；检查项可能刚变）</td>
                        </tr>
                        <tr>
                            <td>③ 再锁</td>
                            <td>换完再锁 {{ eff.lock }} 秒，这个渠道短时间内不再换号；首次激活也上同样的锁</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </SwitchShell>
</template>
