<script setup>
/**
 * 报表小卡（照 Agent2API 客户端「报表」页的 Top 榜形态，压到一屏用）。
 *
 * 一行一个名次：名次徽章 + 名称（副题可选）+ 占比条 + 主读数 + 占比。
 * 列用固定网格，条形的左右缘在每行对齐；前三名给徽章，首名条满色。
 * 页面传前 5 名铺满卡身；卡头右侧可挂一行合计 / 覆盖占比，完整口径放整卡悬停。
 * 没读到（rows 为空）写「—」，不画空壳、不拿 0 冒充。
 */
defineProps({
    /** 卡名（Top 提供商 / Top 账号 / 模型用量） */
    title: { type: String, required: true },
    /** 卡头副题（账期口径） */
    sub: { type: String, default: '' },
    /** 卡头右侧小字（合计 / 前 5 覆盖占比）；空串不占位 */
    extra: { type: String, default: '' },
    /** 主色：indigo（提供商）/ teal（账号）/ violet（模型） */
    tone: { type: String, default: 'indigo' },
    /** 行：[{ key, label, meta, value, pct, bar }] */
    rows: { type: Array, default: () => [] },
    /** 整卡悬停：完整榜单与口径 */
    tip: { type: String, default: '' },
    /** 没读到时的说明 */
    emptyText: { type: String, default: '—' }
});

/** 名次徽章：前三名着色，其余灰字 */
function rankClass(index) {
    if (index === 0) {
        return 'top-1';
    }
    if (index === 1) {
        return 'top-2';
    }
    if (index === 2) {
        return 'top-3';
    }
    return '';
}
</script>

<template>
    <section class="report-card" :class="`tone-${tone}`" :title="tip">
        <div class="report-head">
            <span class="report-name">{{ title }}</span>
            <span class="report-sub">{{ sub }}</span>
            <span v-if="extra" class="report-extra">{{ extra }}</span>
        </div>
        <div v-if="rows.length > 0" class="report-rows">
            <div v-for="(row, index) in rows" :key="row.key" class="report-row" :title="row.tip || ''">
                <span class="report-rank" :class="rankClass(index)">{{ index + 1 }}</span>
                <span class="report-label">
                    <b>{{ row.label }}</b>
                    <i v-if="row.meta">{{ row.meta }}</i>
                </span>
                <span class="report-bar"><i :style="{ width: row.bar }"></i></span>
                <b class="report-value">{{ row.value }}</b>
                <i class="report-pct">{{ row.pct }}</i>
            </div>
        </div>
        <div v-else class="report-empty">{{ emptyText }}</div>
    </section>
</template>

<style scoped>
/* 主色按榜单类型分：提供商靛蓝 / 账号青 / 模型紫，卡头渐变与徽章跟着走 */
.report-card {
    --rep-accent: #6366f1;
    --rep-soft: #eef2ff;
    min-width: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 8px 11px;
    background: #ffffff;
    border: 1px solid var(--line);
    border-left: 3px solid var(--rep-accent);
    border-radius: 12px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

.report-card.tone-teal {
    --rep-accent: #0d9488;
    --rep-soft: #ecfdf5;
}

.report-card.tone-violet {
    --rep-accent: #7c3aed;
    --rep-soft: #f5f3ff;
}

.report-head {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
}

.report-name {
    flex-shrink: 0;
    font-weight: 600;
    font-size: 12px;
    color: var(--text);
}

.report-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10px;
    color: var(--muted);
}

/* 卡头右侧合计 / 覆盖占比：淡灰胶囊，顶到最右 */
.report-extra {
    margin-left: auto;
    flex-shrink: 0;
    padding: 1px 8px;
    border-radius: 999px;
    background: #f1f5f9;
    font-size: 9px;
    color: #64748b;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.report-rows {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

/* 列网格：名次 / 名称 / 条 / 读数 / 占比；条形的左右缘逐行对齐 */
.report-row {
    display: grid;
    grid-template-columns: 16px minmax(84px, 1.15fr) minmax(32px, 1fr) 62px 38px;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 1px 4px;
    margin: 0 -4px;
    border-radius: 6px;
    font-size: 11px;
    line-height: 1.2;
}

.report-row:hover {
    background: rgba(99, 102, 241, 0.06);
}

/* 窄屏（≤1500）：四卡并排后每卡不到 300px，压缩列宽、藏掉副题保名字 */
@media (max-width: 1500px) {
    .report-row {
        grid-template-columns: 16px minmax(60px, 1.2fr) minmax(24px, 1fr) 56px 34px;
        gap: 6px;
    }

    .report-label i {
        display: none;
    }
}

/* 行间细分隔线（从第二行起，线落在上边） */
.report-row + .report-row {
    box-shadow: inset 0 1px 0 #f1f5f9;
}

.report-rank {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    font-size: 9px;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
}

.report-rank.top-1 {
    background: var(--rep-accent);
    color: #ffffff;
    font-weight: 600;
}

.report-rank.top-2 {
    background: var(--rep-soft);
    color: var(--rep-accent);
    font-weight: 600;
}

.report-rank.top-3 {
    background: #e8edf5;
    color: #5b6b82;
    font-weight: 600;
}

.report-label {
    display: flex;
    align-items: baseline;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
}

.report-label b {
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: #334155;
}

.report-label i {
    flex-shrink: 0;
    font-style: normal;
    font-size: 9.5px;
    color: #94a3b8;
    white-space: nowrap;
}

.report-bar {
    height: 6px;
    border-radius: 999px;
    background: #eef1f7;
    overflow: hidden;
}

.report-bar i {
    display: block;
    height: 100%;
    min-width: 2px;
    border-radius: 999px;
    background: var(--rep-accent);
    opacity: 0.32;
}

/* 首名满色，其余同色淡一档，榜首一眼可辨 */
.report-row:first-child .report-bar i {
    opacity: 1;
}

.report-value {
    justify-self: end;
    font-size: 11px;
    font-weight: 600;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.report-pct {
    justify-self: end;
    font-style: normal;
    font-size: 10px;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.report-empty {
    flex: 1;
    display: flex;
    align-items: center;
    font-size: 11px;
    color: var(--muted);
}
</style>
