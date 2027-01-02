/**
 * 自定义签到的出口代理策略（纯逻辑，不做 IO，便于单元测试）。
 *
 * 风控铁律（05-19）：
 * 自定义领取必须复用该账号在网关里当前绑定的代理出口，防止跨账号共用家庭宽带 IP 关联。
 * 凡绑定为代理池（非直连）但节点缺失、已停用、参数不全或协议不支持时，
 * 一律判 available=false（调用方跳过该号），**绝不静默回退直连**。
 */

/**
 * 把网关账号的代理绑定解析成可执行的代理配置。
 *
 * 兼容两种网关返回形状：
 * - 账号清单 GET /api/accounts 的 proxy.config 嵌套（{ config: { source, proxyId } }）；
 * - 账号导出 GET /api/accounts/export 的扁平字段（{ source, proxyId }）。
 *
 * @param {object} gwAccount 网关账号（含 proxy 字段）
 * @param {Array<object>} poolItems 网关代理池 kv.proxyPool.items
 * @returns {{
 *   mode: string,
 *   label: string,
 *   proxyConfig: object|null,
 *   available: boolean,
 *   reason: string,
 *   proxyId: string
 * }}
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
        return {
            mode: 'direct',
            label: '直连（与网关一致）',
            proxyConfig: null,
            available: true,
            reason: '',
            proxyId: ''
        };
    }

    let proxyId = '';
    if (cfg.proxyId) {
        proxyId = String(cfg.proxyId);
    } else if (proxy.proxyId) {
        proxyId = String(proxy.proxyId);
    }
    if (!proxyId) {
        return {
            mode: 'pool',
            label: '代理池（未指定节点）',
            proxyConfig: null,
            available: false,
            reason: '网关侧该号配置了非直连代理（source=' + source + '）但未指定代理节点，拒绝回退直连',
            proxyId: ''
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
            reason: '网关绑定的代理节点 ' + proxyId + ' 在代理池中不存在，拒绝回退直连',
            proxyId
        };
    }

    let nodeName = proxyId;
    if (node.name) {
        nodeName = String(node.name);
    }

    if (node.enabled === false) {
        return {
            mode: 'pool',
            label: nodeName,
            proxyConfig: null,
            available: false,
            reason: '网关绑定的代理节点已停用，拒绝回退直连',
            proxyId
        };
    }
    if (!node.host || !node.port) {
        return {
            mode: 'pool',
            label: nodeName,
            proxyConfig: null,
            available: false,
            reason: '代理节点缺少地址或端口，拒绝回退直连',
            proxyId
        };
    }

    let protocol = '';
    if (node.protocol) {
        protocol = String(node.protocol).toLowerCase();
    }
    if (protocol !== 'socks5' && protocol !== 'socks5h' && protocol !== 'http' && protocol !== 'https') {
        return {
            mode: 'pool',
            label: nodeName,
            proxyConfig: null,
            available: false,
            reason: '代理节点协议不受支持（' + protocol + '），拒绝回退直连',
            proxyId
        };
    }

    let host = String(node.host);
    let hostPart = host;
    if (host.indexOf(':') >= 0 && host.indexOf('[') !== 0) {
        hostPart = '[' + host + ']';
    }
    let portValue = node.port;
    const portNum = Number(node.port);
    if (Number.isFinite(portNum) && portNum > 0) {
        portValue = portNum;
    }
    const port = String(portValue);
    const server = protocol + '://' + hostPart + ':' + port;
    const proxyConfig = {
        server,
        protocol,
        host,
        port: portValue,
        username: '',
        password: ''
    };
    if (node.username) {
        proxyConfig.username = String(node.username);
    }
    if (node.password) {
        proxyConfig.password = String(node.password);
    }

    return {
        mode: 'pool',
        label: nodeName + '（' + protocol + ' ' + host + ':' + port + '）',
        proxyConfig,
        available: true,
        reason: '',
        proxyId
    };
}

/**
 * 只读网关 SQLite 的 kv.proxyPool 解析（纯函数，不直接开库）。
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

/**
 * 该代理协议能否交给本地 HTTP CONNECT 中转桥（hub 浏览器只支持无账密的本机 HTTP 代理）。
 * socks5/socks5h 可以经桥转发；http/https 节点当前不经过桥，按不可用处理。
 *
 * @param {string} protocol 小写协议名
 * @returns {boolean}
 */
export function canBridgeSocks5(protocol) {
    if (protocol === 'socks5') {
        return true;
    }
    if (protocol === 'socks5h') {
        return true;
    }
    return false;
}
