/**
 * 各业务 / 各接入的仓库入口（左下角「仓库入口」与「接入登记」页共用同一份）。
 *
 * 路由中心只有 Router 自己的仓库；每家接入挂它自己的上游仓库 + Router 仓库。
 * 没登记的接入只给 Router 仓库（不猜上游地址）。
 *
 * 只放**代码仓库**：npm 包页 / 官网下载页不算仓库，包名写文档与接入说明，别塞这里。
 */

export const ROUTER_REPO = { label: 'Router 仓库', url: 'https://github.com/huzhw/agent2api-router', role: 'router' };

const ACCESS_REPOS = {
    agent2api: [
        { label: 'Agent2API 网关仓库', url: 'https://github.com/aimod-cc/Agent2API' },
        ROUTER_REPO
    ],
    zcode2api: [
        { label: 'Zcode2API 网关仓库', url: 'https://github.com/7sen1ot/zcode2api' },
        ROUTER_REPO
    ],
    // 日报管家接入的上游是面板自己开的 /wbhub-router 池入口，仓库归面板
    workbuddy: [
        { label: '日报管家面板仓库', url: 'https://github.com/huzhw/daily-report-panel' },
        ROUTER_REPO
    ],
    // 直连 hub 的接入：上游是 Workbuddy2API Hub，和面板那条入口用的是同一个号池
    workbuddy2api: [
        { label: 'Workbuddy2API Hub 仓库', url: 'https://github.com/niyouqianma/workbuddy2api-hub' },
        ROUTER_REPO
    ],
    // Magpie 网关（插件生态的原生宿主）
    magpie: [
        { label: 'Magpie 仓库', url: 'https://github.com/yetone/magpie' },
        ROUTER_REPO
    ],
    // 桥有开源仓库；华为的 deveco CLI 只发 npm 包、没有公开仓库，所以这里只挂桥那一份
    deveco: [
        { label: 'OpenCode2API 桥仓库', url: 'https://github.com/TiaraBasori/OpenCode2API' },
        ROUTER_REPO
    ],
    // Phanthy Code 官方 CLI 没有公开仓库；同样只挂桥那一份
    phanthy: [
        { label: 'OpenCode2API 桥仓库', url: 'https://github.com/TiaraBasori/OpenCode2API' },
        ROUTER_REPO
    ]
};

/**
 * 某块业务的仓库入口清单。
 *
 * @param {string} key 业务 key（route / 各接入 id）
 * @returns {{label: string, url: string}[]} 仓库入口
 */
export function repoLinksOf(key) {
    if (key === 'route') {
        return [ROUTER_REPO];
    }
    return ACCESS_REPOS[key] ?? [ROUTER_REPO];
}

/**
 * 只取上游仓库（去掉 Router 自己的仓库）。
 * 用 role 标记判断，不再按 label 中文文案匹配 —— 改文案不会把过滤逻辑改坏。
 *
 * @param {string} key 业务 key（route / 各接入 id）
 * @returns {{label: string, url: string, role?: string}[]} 上游仓库入口
 */
export function upstreamRepoLinksOf(key) {
    return repoLinksOf(key).filter(repo => repo.role !== 'router');
}
