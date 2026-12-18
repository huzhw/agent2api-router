/**
 * 出口（代理）归一：把账号的 proxy 配置归一成「上游看到哪个 IP」的可比较键。
 *
 * 前后端同一份（服务端算锁的键，前端显示出口标签），别各处再抄一遍。
 *
 * 为什么要拿 host:port 当键而不是 label：label 是人在网关「网络代理」页起的名字，
 * 可以随时改、也可以两条同名；host:port 才是真正决定「上游看到哪个 IP」的东西。
 * 两个 pool 条目指向同一个 host:port 时并成一桶 —— 同出口本来就该一起算。
 *
 * 键的形态：
 * - `direct`：没有代理配置 / `source=direct`（本机出口，多个渠道共用一个 IP）；
 * - `host:port`：静态出口（pool / custom / clash 都解析成真实地址）；
 * - `rotate`：轮询出口（每请求换 IP，没有「当前出口」可读，同渠道归一个桶）；
 * - `fail`：代理解析失败 / 缺 host、port（网关转发时会回退直连，同渠道归一个桶）。
 *
 * @param {object} account 账号对象（proxy 或 meta.proxy 两种形状都认）
 * @returns {{key:string,label:string,source:string,host:string,port:number,error:string}}
 */
export function egressOf(account) {
    // 接入层合并视图里的账号把 proxy 放在 meta 里（见 access/agent2api 的 accountMetaOf），
    // registry 的账号对象是平铺的 —— 两种形状都认，别让调用方自己拆。
    const proxy = account?.proxy && typeof account.proxy === 'object'
        ? account.proxy
        : (account?.meta?.proxy && typeof account.meta.proxy === 'object' ? account.meta.proxy : null);
    if (!proxy) {
        return { key: 'direct', label: '直连', source: 'direct', host: '', port: 0, error: '' };
    }
    const source = String(proxy.source ?? '');
    const label = String(proxy.label ?? '').trim();
    const error = String(proxy.error ?? '');
    if (source === 'direct' || (!source && !label)) {
        return { key: 'direct', label: label || '直连', source: 'direct', host: '', port: 0, error };
    }
    if (source === 'rotate') {
        return { key: 'rotate', label: label || '轮询出口', source, host: '', port: 0, error };
    }
    const host = String(proxy.host ?? '').trim();
    const port = Number(proxy.port) || 0;
    if (error || !host || !port) {
        return { key: 'fail', label: label || '代理不可用', source: source || 'unknown', host, port, error };
    }
    return { key: `${host}:${port}`, label: label || `${host}:${port}`, source, host, port, error };
}

/**
 * 出口键是否「可比较」：`fail` 是代理解析失败（网关转发会回退直连，地址不可信），
 * 不跟任何静态出口合并 —— 合并会把「实际不同 IP」的号误判成同桶。
 *
 * @param {string} key 出口键
 * @returns {boolean} true = 可作为分组键用
 */
export function isComparableEgressKey(key) {
    const text = String(key ?? '');
    return text !== '' && text !== 'fail';
}
