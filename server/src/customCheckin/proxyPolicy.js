/**
 * 自定义签到的出口代理策略（纯逻辑，不做 IO，便于单元测试）。
 *
 * 风控铁律（05-19）：
 * 自定义领取必须复用该账号在网关里当前绑定的代理出口，防止跨账号共用家庭宽带 IP 关联。
 * 凡绑定为代理池（非直连）但节点缺失、已停用、参数不全时，一律判 available=false（调用方跳过该号），
 * **绝不静默回退直连**。
 */

/**
 * 解析网关账号的代理绑定，给出浏览器可用的代理配置。
 *
 * @param {object} gwAccount 网关账号概要（含 proxy 字段，来自网关 GET /api/accounts）
 * @param {Array<object>} poolItems 网关代理池 kv.proxyPool.items（由只读网关库读出后传入）
 * @returns {{ mode: string, label: string, proxyConfig: object|null, available: boolean, reason: string }}
 */
export function resolveAccountProxyPolicy(gwAccount, poolItems) {
    let proxy = {};
    if (gwAccount && gwAccount.proxy && typeof gwAccount.proxy === 'object') {
        proxy = gwAccount.proxy;
    }
    let cfg = {};
    if (proxy.config && typeof proxy.config === 'object') {
        cfg = proxy.config;
    }

    let source = 'direct';
    if (cfg.source) {
        source = String(cfg.source);
    } else if (proxy.source) {
        source = String(proxy.source);
    }

    if (source === 'direct') {
        return { mode: 'direct', label: '直连（与网关一致）', proxyConfig: null, available: true, reason: '' };
    }

    let proxyId = '';
    if (cfg.proxyId) {
        proxyId = String(cfg.proxyId);
    }
    if (!proxyId) {
        return {
            mode: 'pool',
            label: '代理池（未指定节点）',
            proxyConfig: null,
            available: false,
            reason: '网关侧该号配置了非直连代理（source=' + source + '）但未指定代理节点，拒绝回退直连'
        };
    }

    let items = [];
    if (Array.isArray(poolItems)) {
        items = poolItems;
    }
    let node = null;
    for (const item of items) {
        if (item && String(item.id) === proxyId) {
            node = item;
            break;
        }
    }

    if (!node) {
        return {
            mode: 'pool',
            label: '代理节点缺失（' + proxyId + '）',
            proxyConfig: null,
            available: false,
            reason: '网关绑定的代理节点 ' + proxyId + ' 在代理池中不存在，拒绝回退直连'
        };
    }

    let nodeName = String(proxyId);
    if (node.name) {
        nodeName = String(node.name);
    }

    if (node.enabled === false) {
        return {
            mode: 'pool',
            label: nodeName,
            proxyConfig: null,
            available: false,
            reason: '网关绑定的代理节点已停用，拒绝回退直连'
        };
    }
    if (!node.host || !node.port) {
        return {
            mode: 'pool',
            label: nodeName,
            proxyConfig: null,
            available: false,
            reason: '代理节点缺少地址或端口，拒绝回退直连'
        };
    }

    let protocol = 'http';
    if (node.protocol) {
        protocol = String(node.protocol).toLowerCase();
    }
    if (protocol !== 'socks5' && protocol !== 'http' && protocol !== 'https') {
        protocol = 'http';
    }
    const server = protocol + '://' + node.host + ':' + node.port;
    const proxyConfig = { server };
    if (node.username) {
        proxyConfig.username = String(node.username);
    }
    if (node.password) {
        proxyConfig.password = String(node.password);
    }

    return {
        mode: 'pool',
        label: nodeName + '（' + protocol + ' ' + node.host + ':' + node.port + '）',
        proxyConfig,
        available: true,
        reason: ''
    };
}

/**
 * 只读网关 SQLite 读取代理池节点列表（只读数组，不写库；由调用方通过 gatewayDb.withDb 执行 SQL 后传入这里不直接开库）。
 * 本模块只提供从 kv 行解析 items 的纯函数。
 *
 * @param {string|null|undefined} kvValue kv.proxyPool 的 value JSON 字符串
 * @returns {Array<object>}
 */
export function parseProxyPoolItems(kvValue) {
    if (!kvValue) {
        return [];
    }
    try {
        const parsed = JSON.parse(String(kvValue));
        if (parsed && Array.isArray(parsed.items)) {
            return parsed.items;
        }
        return [];
    } catch {
        return [];
    }
}
