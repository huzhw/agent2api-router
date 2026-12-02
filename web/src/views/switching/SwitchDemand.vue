<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtTokens } from '../../format.js';

/**
 * 换号规则 · 第 1 环「定需求」：算上下文与输出，落到哪条规格。
 * 数字全部读共享 composable，口径与调度器一致。
 */
const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="1"
        lead="第 1 环 · 定需求：先算这个请求多大"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage1">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">先算这个请求多大（定需求）</div>
                        <div class="plan-sw-sub">上下文、输出各算多少，落到哪条规格 · 档位先做硬门槛，够用的条目里再优先小档（省成本）</div>
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">算出规格 → 进第 2 环</span>
                    <span class="sw-chip warn">输出装不下 → 照走，第 3 环挑输出最大的兜底</span>
                </div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-case" />
                        <col class="c-rule" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>算什么</th>
                            <th>规矩</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>上下文</td>
                            <td>消息字符数 ÷ {{ eff.charsPerToken }}（宁多勿少，向上取整；每条消息另加 8 字开销）</td>
                        </tr>
                        <tr>
                            <td>输出要多少（三个取最小）</td>
                            <td>① 客户端说要多大：请求里的 max_tokens / max_completion_tokens，不传按 {{ fmtTokens(eff.defaultMaxTokens) }} 算；<br />
                                ② 最近实际吐多大：每个「渠道×模型」留最近 {{ eff.tierEstimateWindow }} 条成功请求的真实输出，取第 95% 大的那条再乘 {{ eff.tierEstimateSafety }}（样本不足跳过这条）；<br />
                                ③ 封顶：最多算到 {{ fmtTokens(eff.tierOutputCap) }}，防止个别超长请求把档位顶上去</td>
                        </tr>
                        <tr>
                            <td>定档</td>
                            <td>上下文门槛：没超 {{ fmtTokens(eff.upgradeCtx) }} 按 {{ fmtTokens(eff.tierFirst) }} 算，超了按 {{ fmtTokens(eff.tierTop) }} 算；再按「输出要多少」顺次找第一条「上下文够 && 输出够」的规格</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </SwitchShell>
</template>
