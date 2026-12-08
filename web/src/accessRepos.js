/**
 * 各业务 / 各接入的仓库入口（左下角「仓库入口」与「接入登记」页共用同一份）。
 *
 * 路由中心只有 Router 自己的仓库；每家接入挂它自己的上游仓库 + Router 仓库。
 * 没登记的接入只给 Router 仓库（不猜上游地址）。
 */

const ROUTER_REPO = { label: 'Router 仓库', url: 'https://github.com/huzhw/agent2api-router' };

const ACCESS_REPOS = {
    agent2api: [
        { label: 'Agent2API 网关仓库', url: 'https://github.com/aimod-cc/Agent2API' },
        ROUTER_REPO
    ],
    zcode2api: [
        { label: 'Zcode2API 网关仓库', url: 'https://github.com/7sen1ot/zcode2api' },
        ROUTER_REPO
    ],
    workbuddy: [
        { label: 'Workbuddy2API Hub 仓库', url: 'https://github.com/niyouqianma/workbuddy2api-hub' },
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
