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
                        <div class="plan-sw-title"><span class="plan-sw-step">1</span>先算这个请求多大（定需求）</div>
                        <div class="plan-sw-sub">上下文、输出各算多少，落到哪条规格 · 档位先做硬门槛，够用的条目里再优先小档（省成本）</div>
                    </div>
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
                            <td>以同一会话上一单成功响应返回的 token 数为锚（total_tokens，缺省用 prompt_tokens + completion_tokens），新增粗估差值先按「上一单真实 prompt_tokens ÷ 上次字符粗估」折成真 token，再扣掉上一单回复的 completion_tokens；首单、没有会话 id、历史压缩（本轮粗估比上次小）或样本比例失真时按消息字符数 ÷ {{ eff.charsPerToken }} 粗估（每条消息另加 8 字开销；宁多勿少，向上取整）；再按对外模型最大上下文 {{ fmtTokens(eff.publicMaxInput) }} 封顶</td>
                        </tr>
                        <tr>
                            <td>输出要多少（各上限取最小）</td>
                            <td>① 客户端说要多大：请求里的 max_tokens / max_completion_tokens，不传按 {{ fmtTokens(eff.defaultMaxTokens) }} 算；<br />
                                ② 上一单实际吐多大：同一会话上一单成功响应返回的 completion_tokens（首单没有返回数就跳过这条）；<br />
                                ③ 封顶：最多算到 {{ fmtTokens(eff.outputCapLimit) }}（对外模型最大输出 {{ fmtTokens(eff.publicMaxOutput) }} 与 tierOutputCap {{ fmtTokens(eff.tierOutputCap) }} 取小，0 = 不额外封顶）</td>
                        </tr>
                        <tr>
                            <td>定档</td>
                            <td>按上下文与输出需求，顺次找第一条「上下文够 && 输出够」的规格（最小够用），不再按固定门槛一步跳最大档</td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">算出规格 → 进第 2 环</span>
                    <span class="sw-chip warn">输出装不下 → 照走，第 3 环挑输出最大的兜底</span>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 第 1 环：单卡规则表 + 底部出口（白卡 / 细线分隔，只在本页生效）── */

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

/* 环序号：卡头左侧的小圆章，便于和五环导航对号 */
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

/* 出口标签：细胶囊 + 小圆点，不用大色块 */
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
