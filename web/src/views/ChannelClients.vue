<script setup>
import { computed, onMounted, ref } from 'vue';
import { fetchState } from '../api.js';
import { CLIENT_UA_REFERENCE } from '../clientUaReference.js';
import { fmtClock } from '../format.js';

/**
 * 渠道客户端页（只读）：各中转站官方客户端的 UA 与配套身份头对照表。
 * 数据是静态参考（clientUaReference.js），本页无任何编辑 / 写入；
 * 「在用」列来自网关渠道同步（fetchState），读不到就不高亮，不影响表格。
 */
const activeChannels = ref({});
const updatedAt = ref(0);

async function refreshActive() {
    try {
        const state = await fetchState();
        const map = {};
        for (const channel of state.channels ?? []) {
            map[channel.id] = channel;
        }
        activeChannels.value = map;
        updatedAt.value = Date.now();
    } catch {
        // 渠道清单读不到就保留上次高亮；首帧为空时表格照常展示
    }
}

onMounted(refreshActive);

const activeCount = computed(() =>
    CLIENT_UA_REFERENCE.filter(row => activeChannels.value[row.channel]).length);

function isActive(channel) {
    return !!activeChannels.value[channel];
}

/** 在用渠道优先用网关同步回来的显示名，其余用参考表自带名字。 */
function channelLabel(row) {
    const live = activeChannels.value[row.channel];
    return live?.label ?? row.label;
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    各中转站官方客户端发什么 UA，一页看全；转发端只透传调用方的头，本页只做参考、不做配置
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">在用状态取自网关同步 · 更新于 {{ updatedAt ? fmtClock(updatedAt) : '—' }}</span>
                    <button class="btn small" title="重拉渠道清单更新「在用」高亮" @click="refreshActive">刷新</button>
                </div>
            </div>

            <div class="plan-notice info">
                数据来源：网关已部署的提供商插件实测（2026-11-30）+ 插件源码 / 预置卡核对，上游改版会过时；
                真正对上游报什么身份由<b>网关的账号级设置</b>决定。标「待补」的条目等插件源码核对后回填。
            </div>

            <table class="plan-table plan-clients-table">
                <colgroup>
                    <col class="c-active" />
                    <col class="c-channel" />
                    <col class="c-ua" />
                    <col class="c-extra" />
                    <col class="c-note" />
                </colgroup>
                <thead>
                    <tr>
                        <th>在用</th>
                        <th>渠道</th>
                        <th>官方客户端 User-Agent</th>
                        <th>配套身份头</th>
                        <th>备注</th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="row in CLIENT_UA_REFERENCE"
                        :key="row.channel"
                        :class="{ 'row-active': isActive(row.channel) }"
                    >
                        <td>
                            <span v-if="isActive(row.channel)" class="active-tag" title="网关里这个渠道还有账号在用">在用</span>
                        </td>
                        <td>
                            <div class="channel-name">{{ channelLabel(row) }}</div>
                            <div class="channel-id">{{ row.channel }}</div>
                        </td>
                        <td><code class="ua-ref-code">{{ row.ua }}</code></td>
                        <td class="extra-cell">{{ row.extra || '—' }}</td>
                        <td class="note-cell">{{ row.note || '—' }}</td>
                    </tr>
                </tbody>
            </table>

            <div class="footer-row">
                <span class="footer-note">在用 {{ activeCount }} / {{ CLIENT_UA_REFERENCE.length }} 家 · 纯参考页，无任何写入</span>
            </div>
        </section>
    </div>
</template>
