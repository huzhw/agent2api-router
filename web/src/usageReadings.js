/**
 * 余额读数规则：从网关 `usage` 形状推导出「主读数 / 逐窗口读数 / 明细」。
 *
 * 规则对齐 Agent2API 原生前端（`ui-shared/usage-readings.ts` 与
 * `accounts-usage-windows-data.ts`），只做面板余额列需要的部分：
 * 逐字段探测（不按渠道硬编码），百分比与绝对值分开，快照类明细不当作积分包。
 *
 * 这里全部是纯函数：后端只负责透传 usage 白名单字段，展示口径只在本文件一处。
 */

/** 数值字段 → number 或 null（空串、非数字都算「不知道」，不落成 0）。 */
export function usageNumberOrNull(value) {
    if (typeof value !== 'number' && typeof value !== 'string') {
        return null;
    }
    if (typeof value === 'string' && !value.trim()) {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * 是否积分单位。与原生的判据一致：中英文「积分」。
 * 单数 `credit`（Cline）不在其中，原生也按原文展示。
 */
export function isCreditUnit(unit) {
    const text = String(unit ?? '').trim();
    return text === '积分' || text.toLowerCase() === 'credits';
}

/** 单位 → 界面文案：积分类统一写「积分」，其余原样（百分比保留 %）。 */
export function usageUnitLabel(unit) {
    const text = String(unit ?? '').trim();
    if (isCreditUnit(text)) {
        return '积分';
    }
    return text;
}

/**
 * 单条窗口读数 → 展示串。
 * 有 `view` 且是上游原始展示串时优先用；否则按剩余量 / 比例拼。
 */
export function usageWindowView(row) {
    const supplied = typeof row?.view === 'string' ? row.view.trim() : '';
    const remaining = usageNumberOrNull(row?.remaining);
    const limit = usageNumberOrNull(row?.limit);
    const ratio = usageNumberOrNull(row?.remainingPercent);
    const unit = typeof row?.unit === 'string' ? usageUnitLabel(row.unit) : '';
    if (row?.unlimited === true && (!supplied || supplied === '不限')) {
        return '不限';
    }
    if (remaining !== null && (!supplied || /^剩余 [-+\d.eE]+(?: \/ [-+\d.eE]+)?(?: .+)?$/.test(supplied))) {
        const text = limit === null ? `剩 ${fmtNumber(remaining)}` : `剩 ${fmtNumber(remaining)} / ${fmtNumber(limit)}`;
        return [text, unit].filter(Boolean).join(' ');
    }
    // 裸「已用 / 总量」串（minimax-code 的 Credits）：上游第一位是已用量，不能原样当余额；
    // 只按结构化剩余量写剩余，不带总量。
    if (remaining !== null && /^[-+\d.eE]+\s*\/\s*[-+\d.eE]+$/.test(supplied)) {
        return [`剩 ${fmtNumber(remaining)}`, unit].filter(Boolean).join(' ');
    }
    if (ratio !== null && (!supplied || /^剩余 [-+\d.]+%$/.test(supplied))) {
        return `剩余 ${Math.round(Math.max(0, Math.min(100, ratio)))}%`;
    }
    return supplied || '—';
}

/** 上游自带的紧凑读数串（如「1亿 token」「剩 100% · 4 天后重置」）。 */
export function usageAvailableViewOf(usage) {
    if (!usage || typeof usage !== 'object') {
        return '';
    }
    const supplied = typeof usage.availableView === 'string' ? usage.availableView.trim() : '';
    if (!supplied) {
        return '';
    }
    const noQuota = Array.isArray(usage.plans)
        && Array.isArray(usage.wallets) && usage.wallets.length === 0
        && usageNumberOrNull(usage.available) === null && usage.unlimited !== true;
    if (noQuota) {
        return '无额度';
    }
    return supplied;
}

/**
 * 「查询成功但上游没给额度」的空状态。
 * 与失败区分开：这不是错误，也不代表余额为零。
 */
export function usageEmptyStateOf(usage) {
    if (!usage || typeof usage !== 'object' || usage.empty !== true || usage.error) {
        return null;
    }
    const reason = typeof usage.emptyText === 'string' ? usage.emptyText.trim() : '';
    return {
        text: '暂无额度信息',
        detail: [reason, '查询已成功，但上游未提供额度数据，不代表余额为零。'].filter(Boolean).join(' · ')
    };
}

/** 快照型钱包不是余额包（可用 / 冻结这类读数，只展示不参与求和）。 */
export function isSnapshotWallet(wallet) {
    return wallet?.snapshot === true || wallet?.type === 'magicubes';
}

/** 这些钱包条目描述的是运行维度，不是余额（原生注释里 Trae 踩过这个坑）。 */
const NON_BALANCE_WALLET_TYPES = new Set(['solo_parallel', 'solo_package', 'fast_request_per']);

/**
 * `available` 为空时，用钱包里第一份真正的余额读数兜底。
 * 跳过快照型与运行维度型，避免把「并发 2 路」显示成「2 积分」。
 */
export function balanceWalletOf(wallets) {
    for (const wallet of Array.isArray(wallets) ? wallets : []) {
        if (!wallet || typeof wallet !== 'object') {
            continue;
        }
        if (NON_BALANCE_WALLET_TYPES.has(String(wallet.type || ''))) {
            continue;
        }
        if (isSnapshotWallet(wallet)) {
            continue;
        }
        if (usageNumberOrNull(wallet.balance) !== null) {
            return wallet;
        }
    }
    return null;
}

/**
 * 积分包清单。原生对旧版魔粒的 `remain` 语义做过一次转换；
 * 其余渠道原样返回，`snapshot` 项由调用方另行处理。
 */
export function creditPacksOf(usage) {
    const packs = Array.isArray(usage?.credits) ? usage.credits.filter(item => item && typeof item === 'object') : [];
    const legacy = Array.isArray(usage?.wallets) && usage.wallets.some(wallet => wallet?.type === 'magicubes');
    if (!legacy) {
        return packs;
    }
    return packs.map(pack => {
        if (pack.snapshot === true || pack.record === true) {
            return pack;
        }
        const { remain, ...rest } = pack;
        switch (pack.name) {
            case '可用魔粒':
                return { ...rest, key: 'available', name: '可用余额', balance: remain, unit: '魔粒', snapshot: true };
            case '冻结魔粒':
                return { ...rest, key: 'frozen', name: '冻结余额', balance: remain, unit: '魔粒', snapshot: true };
            case '今日已用（次）':
                return { ...rest, key: 'used-today', name: '今日已用', used: pack.used ?? remain, unit: '次', daily: true, snapshot: true };
            default:
                return pack;
        }
    });
}

/** 快照读数：不计算耗尽 / 到期 / 剩余比例，仅作明细展示。 */
export function snapshotReadingsOf(usage) {
    return creditPacksOf(usage)
        .filter(pack => pack.snapshot === true)
        .map(pack => {
            const used = usageNumberOrNull(pack.used);
            const value = used ?? usageNumberOrNull(pack.balance) ?? usageNumberOrNull(pack.remain);
            const unit = String(pack.unit || '').trim();
            const name = String(pack.name || '').trim() || '明细';
            const view = value === null
                ? '—'
                : unit === '次'
                    ? `${fmtNumber(value)} 次`
                    : unit
                        ? `${fmtNumber(value)} ${usageUnitLabel(unit)}`
                        : fmtNumber(value);
            return {
                name,
                view,
                tone: used !== null || pack.key === 'frozen' || value === null || value <= 0 ? 'muted' : 'ok',
                daily: pack.daily === true
            };
        });
}

/** 逐窗口读数（百分比型渠道的主展示形态）。 */
export function usageWindows(usage) {
    const rows = Array.isArray(usage?.windows) ? usage.windows : [];
    const readings = [];
    for (const [index, row] of rows.entries()) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            continue;
        }
        const group = typeof row.group === 'string' ? row.group.trim() : '';
        const window = [row.window, row.label].find(value => typeof value === 'string' && value.trim()) || '';
        if (!group && !window) {
            continue;
        }
        const percent = usageNumberOrNull(row.remainingPercent);
        const unlimited = row.unlimited === true;
        const onlyPercent = usageNumberOrNull(row.remaining) === null && usageNumberOrNull(row.limit) === null && !unlimited;
        readings.push({
            id: [group, window, index].filter(Boolean).join('-'),
            group,
            window: String(window).trim(),
            label: [group, String(window).trim()].filter(Boolean).join(' · ') || '额度',
            view: usageWindowView(row),
            percent: percent === null ? null : Math.max(0, Math.min(100, percent)),
            percentText: onlyPercent && percent !== null ? `${fmtNumber(Math.round(percent))}%` : '',
            unlimited,
            resetsAt: usageNumberOrNull(row.resetsAt),
            expiresAt: usageNumberOrNull(row.expiresAt),
            aside: row.aside === true,
            tone: unlimited ? 'ok' : percent === null ? 'muted' : percent < 20 ? 'warn' : 'ok'
        });
    }
    return readings;
}

/** 补充读数：套餐名、钱包展示串（去重后给悬停与明细弹层用）。 */
export function usageSupplementReadingsOf(usage) {
    if (!usage || typeof usage !== 'object') {
        return [];
    }
    const readings = [];
    const subscription = usage.subscription;
    if (subscription && typeof subscription.planName === 'string' && subscription.planName.trim()) {
        readings.push(`套餐 ${subscription.planName.trim()}`);
    }
    if (typeof usage.balanceView === 'string' && usage.balanceView.trim()) {
        readings.push(usage.balanceView.trim());
    }
    for (const wallet of Array.isArray(usage.wallets) ? usage.wallets : []) {
        if (!wallet || typeof wallet !== 'object') {
            continue;
        }
        const balance = usageNumberOrNull(wallet.balance);
        const view = typeof wallet.balanceView === 'string' && wallet.balanceView.trim()
            ? wallet.balanceView.trim()
            : balance === null ? '' : fmtNumber(balance);
        if (!view) {
            continue;
        }
        const name = typeof wallet.displayName === 'string' && wallet.displayName.trim()
            ? wallet.displayName.trim()
            : typeof wallet.type === 'string' ? wallet.type : '明细';
        readings.push([name, view].filter(Boolean).join(' '));
    }
    return [...new Set(readings)];
}

/** 部分读数缺失的警告（原样保留上游文案）。 */
export function usageWarningsOf(usage) {
    return Array.isArray(usage?.warnings)
        ? usage.warnings.filter(item => typeof item === 'string' && Boolean(item.trim()))
        : [];
}

/**
 * 余额格主读数：按原生 `usageSummary` 的分支顺序判定。
 *
 * 返回 `{ kind, text, title, windows, percent }`：
 * - `windows` 非空时由调用方逐窗口画，`text` 只作兜底；
 * - `percent` 是主额度的剩余比例（有才画细线）。
 */
export function usageSummary(usage) {
    if (usage === null || usage === undefined) {
        return { kind: 'muted', text: '未查询', title: '网关还没有这个账号的余额查询记录', windows: [], percent: null };
    }
    if (usage.error) {
        return { kind: 'bad', text: '查询失败', title: String(usage.error), windows: [], percent: null };
    }
    if (typeof usage !== 'object' || Array.isArray(usage)) {
        return { kind: 'muted', text: '无数据', title: '', windows: [], percent: null };
    }
    const empty = usageEmptyStateOf(usage);
    if (empty) {
        return { kind: 'muted', text: empty.text, title: empty.detail, windows: [], percent: null };
    }
    const windows = usageWindows(usage);
    // 判据用原始数组：有些渠道的窗口行只有 name、没有 group/window（Codar），
    // 过滤后画不出行，但「这家是分窗口额度」这件事仍要如实说。
    const hasWindows = Array.isArray(usage.windows) && usage.windows.length > 0;
    if (hasWindows) {
        return {
            kind: usageWarningsOf(usage).length ? 'warn' : 'ok',
            text: '分窗口额度',
            title: windows.map(row => `${row.label} ${row.view}`).join(' · '),
            windows,
            percent: null
        };
    }
    // totalLeft 是 workbuddy 的既有形状；后端会给其它家透传 null，
    // 所以按「有数值」判断，不能只看键存不存在。
    const totalLeft = usageNumberOrNull(usage.totalLeft);
    if (totalLeft !== null || usage.unlimited === true) {
        const total = usage.unlimited === true ? '∞' : fmtNumber(totalLeft);
        return { kind: 'ok', text: `可用 ${total}`, title: `总剩余 ${total}`, windows: [], percent: null };
    }
    if (Object.prototype.hasOwnProperty.call(usage, 'available') || Array.isArray(usage.wallets)) {
        const unit = usageUnitLabel(String(usage.unit || '积分'));
        const wallets = Array.isArray(usage.wallets) ? usage.wallets : [];
        const fallbackWallet = usage.available == null ? balanceWalletOf(wallets) : null;
        const availableView = usageAvailableViewOf(usage);
        let text;
        if (availableView) {
            text = availableView;
        } else if (fallbackWallet) {
            text = `可用 ${fmtNumber(usageNumberOrNull(fallbackWallet.balance))} ${usageUnitLabel(String(fallbackWallet.unit || unit))}`;
        } else {
            const value = usageNumberOrNull(usage.available);
            text = unit === '%' && value !== null ? `可用 ${fmtNumber(value)}%` : `可用 ${fmtNumber(value)} ${unit}`;
        }
        const titleParts = [text, ...usageSupplementReadingsOf(usage)];
        const warnings = usageWarningsOf(usage);
        if (warnings.length) {
            titleParts.push(...warnings);
        }
        const walletPercent = wallets
            .filter(wallet => wallet && typeof wallet === 'object' && !isSnapshotWallet(wallet))
            .map(wallet => usageNumberOrNull(wallet.percent) ?? usageNumberOrNull(wallet.remainingPercent))
            .find(percent => percent !== null);
        return {
            kind: warnings.length ? 'warn' : usageNumberOrNull(usage.available) === null && !fallbackWallet ? 'muted' : 'ok',
            text: warnings.length ? `${text} ⚠` : text,
            title: [...new Set(titleParts.filter(Boolean))].join(' · '),
            windows: [],
            percent: walletPercent === undefined ? null : walletPercent
        };
    }
    return { kind: 'muted', text: '无数据', title: '上游未返回可识别的余额数据', windows: [], percent: null };
}

/**
 * 明细弹层内容：快照读数 + 非快照积分包 + 钱包补充。
 * 每行 `{ name, view, tone }`，顺序与原生的「积分明细」一致：快照在前，积分包在后。
 */
export function usageDetailLines(usage) {
    if (!usage || typeof usage !== 'object' || usage.error) {
        return [];
    }
    const lines = [];
    for (const reading of snapshotReadingsOf(usage)) {
        lines.push({ name: reading.name, view: reading.view, tone: reading.tone });
    }
    for (const pack of creditPacksOf(usage)) {
        if (pack.snapshot === true) {
            continue;
        }
        const remain = usageNumberOrNull(pack.remain);
        const total = usageNumberOrNull(pack.total);
        if (remain === null && total === null) {
            continue;
        }
        const unit = usageUnitLabel(String(pack.unit || usage.unit || ''));
        const percent = usageNumberOrNull(pack.remainingPercent);
        const viewParts = [];
        if (remain !== null) {
            // 百分比额度（Tabbit）的 remain 也是百分数，不能拼成「100 积分」。
            viewParts.push(unit === '%'
                ? `剩 ${fmtNumber(remain)}%`
                : (total === null ? `剩 ${fmtNumber(remain)}` : `剩 ${fmtNumber(remain)} / ${fmtNumber(total)}`));
        } else if (percent !== null) {
            viewParts.push(`剩 ${fmtNumber(Math.round(percent))}%`);
        }
        if (unit && unit !== '%') {
            viewParts.push(unit);
        }
        const expireAt = usageNumberOrNull(pack.expireAt ?? pack.resetsAt);
        if (expireAt !== null) {
            viewParts.push(`${formatDay(expireAt)} ${pack.resetsAt !== undefined && pack.expireAt === undefined ? '重置' : '到期'}`);
        }
        lines.push({
            name: String(pack.name || '积分'),
            view: viewParts.join(' · '),
            tone: remain !== null && remain <= 0 ? 'muted' : 'ok'
        });
    }
    // 钱包补充：快照型钱包已在上面画过（避免「可用余额 / 魔粒余额」重复），
    // 同名只留第一条；名称取完整 displayName，不按空格拆。
    const seen = new Set(lines.map(line => line.name));
    for (const wallet of Array.isArray(usage.wallets) ? usage.wallets : []) {
        if (!wallet || typeof wallet !== 'object' || isSnapshotWallet(wallet)) {
            continue;
        }
        const name = typeof wallet.displayName === 'string' && wallet.displayName.trim()
            ? wallet.displayName.trim()
            : typeof wallet.type === 'string' ? wallet.type : '明细';
        if (seen.has(name)) {
            continue;
        }
        const balance = usageNumberOrNull(wallet.balance);
        const view = typeof wallet.balanceView === 'string' && wallet.balanceView.trim()
            ? wallet.balanceView.trim()
            : balance === null ? '' : fmtNumber(balance);
        if (!view) {
            continue;
        }
        seen.add(name);
        lines.push({ name, view, tone: 'muted' });
    }
    const subscription = usage.subscription;
    if (subscription && typeof subscription.planName === 'string' && subscription.planName.trim()) {
        lines.push({ name: '套餐', view: subscription.planName.trim(), tone: 'muted' });
    }
    return lines;
}

/**
 * 渠道 / 分组余额合计 → 一行展示串（账号与余额分组带、总览渠道卡片共用）。
 * 数据来自后端 aggregateBalance：绝对值按同类单位求和，比例型取组内最紧一条。
 * - 绝对值：label + 数值 + 单位；
 * - 比例型：固定「最紧额度」+ 百分比（账号与余额分组带用；总览卡片改用
 *   后端 percentAvg 的平均百分比）；
 * - 组内有「不限」账号：值写 ∞；
 * - 完全没有读数：值写 —（灰），不拿 0 冒充。
 *
 * `options.additiveLabel` 由调用方定口径名：账号与余额分组带用「可用合计」，
 * 卡片类展示可以只取数值与单位、忽略 label。
 */
export function balanceAggregateView(balance, options = {}) {
    const hasBalance = Boolean(balance) && (balance.mode !== null || balance.unlimited > 0);
    const unit = hasBalance && balance.unit ? usageUnitLabel(balance.unit) : '';
    const additiveLabel = options.additiveLabel || '可用合计';
    if (!hasBalance) {
        return {
            label: additiveLabel,
            value: '—',
            unit: '',
            muted: true,
            title: '没有可读的余额数据（网关未查询或上游未提供额度）'
        };
    }
    if (balance.mode === 'ratio') {
        const title = [
            `合计 ${balance.counted} / ${balance.total} 个账号的额度`,
            '只有剩余比例、没有可相加的绝对值'
        ].join(' · ');
        return {
            label: '最紧额度',
            value: balance.percent === null ? '—' : `${fmtNumber(balance.percent)}%`,
            unit: '',
            muted: balance.percent === null,
            title
        };
    }
    const extra = [`合计 ${balance.counted} / ${balance.total} 个账号的余额`];
    if (balance.unlimited > 0) {
        extra.push(`另有 ${balance.unlimited} 个账号不限`);
    }
    // 单位不一时没并进合计的账号：逐单位写明，避免「只统计到一部分」被误读成全渠道余额
    for (const skipped of Array.isArray(balance.skippedUnits) ? balance.skippedUnits : []) {
        const skippedUnit = usageUnitLabel(skipped.unit);
        extra.push(`另有 ${skipped.count} 个号按「${skippedUnit}」计，未并入`);
    }
    if (balance.soonSum !== null) {
        extra.push(`即将过期 ${fmtNumber(balance.soonSum)} ${unit}`.trim());
    }
    if (balance.todaySum !== null) {
        extra.push(`今天到期 ${fmtNumber(balance.todaySum)} ${unit}`.trim());
    }
    if (balance.unlimited > 0) {
        return { label: additiveLabel, value: '∞', unit: '', muted: false, title: extra.join(' · ') };
    }
    return {
        label: additiveLabel,
        value: balance.sum === null ? '—' : fmtNumber(balance.sum),
        unit,
        muted: balance.sum === null,
        title: extra.join(' · ')
    };
}

/** 明细 / 余额格的悬停说明：全部明细 + 警告 + 上次成功时刻。 */
export function usageTitleOf(usage) {
    if (!usage) {
        return '未查询';
    }
    if (usage.error) {
        return String(usage.error);
    }
    const lines = usageDetailLines(usage).map(line => `${line.name}：${line.view}`);
    lines.push(...usageWarningsOf(usage));
    if (usage.stale) {
        lines.unshift('读数已过期（账号的余额查询配置变过，需要网关重新查询）');
    }
    if (usage.lastSuccessAt) {
        lines.push(`上次成功查询：${formatFullTime(usage.lastSuccessAt)}`);
    }
    return lines.join('\n') || '没有可读的积分明细';
}

/* ─── 数字与时间格式（与 format.js 同口径，避免循环依赖） ─── */

/** 数字格式化：整数不带小数、小数留 1~2 位，超大缩写亿/万（与 format.js 同口径，避免循环依赖）。 */
export function fmtNumber(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    if (number >= 100000000) {
        return `${(number / 100000000).toFixed(1).replace(/\.0$/, '')}亿`;
    }
    if (number >= 10000) {
        return `${(number / 10000).toFixed(1).replace(/\.0$/, '')}万`;
    }
    if (Number.isInteger(number)) {
        return String(number);
    }
    return number.toFixed(2).replace(/\.?0+$/, '');
}

function toMillis(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        return 0;
    }
    return number < 1e12 ? number * 1000 : number;
}

function formatDay(value) {
    const time = toMillis(value);
    if (!time) {
        return '—';
    }
    return new Date(time).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

function formatFullTime(value) {
    const time = toMillis(value);
    if (!time) {
        return '—';
    }
    return new Date(time).toLocaleString('zh-CN', { hour12: false });
}
