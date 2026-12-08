/**
 * zcode2api 单号组规划与执行。
 *
 * zcode2api 的网关自己挑号，没有「请求级指定账号」；要锁到单号只能：
 * 每号一个分组（a2a-acct-<suffix>）→ 每个分组建一把专用 key（group_order 只含该组）。
 * Router 转发时用该账号的专用 key，网关的候选池就只剩这一个号。
 *
 * 幂等口径：组 / key 都按名字复用，账号已经在目标组就不动；第二次执行零写操作。
 * 安全口径：key 明文只进内存 Map（accountId → secret），绝不落盘、不进日志、不进返回值。
 */

/** 单号组 / 单号 key 的统一前缀 */
export const ACCT_GROUP_PREFIX = 'a2a-acct-';

/**
 * 取非空字符串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
 */
function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 取错误信息：优先 Error.message，否则转字符串。
 *
 * @param {unknown} error 错误
 * @returns {string} 错误信息
 */
function messageOf(error) {
    if (error && typeof error.message === 'string' && error.message !== '') {
        return error.message;
    }
    return String(error);
}

/**
 * 账号 id 后缀：取账号 id 里最后 8 个字母数字并转小写。
 * 规则参考 groupReconciler.accountSuffix（这里独立实现，避免跨模块耦合）。
 *
 * @param {string} accountId 账号 id
 * @returns {string} 8 位以内的后缀
 */
export function suffixOf(accountId) {
    const compact = String(accountId ?? '').replace(/[^0-9a-zA-Z]/g, '');
    if (!compact) {
        return 'unknown';
    }
    return compact.slice(-8).toLowerCase();
}

/**
 * 单号组名 / 单号 key 名。
 *
 * @param {string} accountId 账号 id
 * @returns {string} `a2a-acct-<suffix>`
 */
export function groupNameOf(accountId) {
    return `${ACCT_GROUP_PREFIX}${suffixOf(accountId)}`;
}

/**
 * 账号当前分组 id：兼容管理端 snake_case（group_id）与本地读数 camelCase（groupId）。
 *
 * @param {object} account 账号
 * @returns {string} 分组 id（没有为空串）
 */
function groupIdOf(account) {
    const snake = textOf(account?.group_id);
    if (snake) {
        return snake;
    }
    return textOf(account?.groupId);
}

/**
 * 账号 family。
 *
 * @param {object} account 账号
 * @returns {string} family
 */
function familyOf(account) {
    return textOf(account?.family);
}

/**
 * 按 accountFamilies 白名单过滤：空数组 = 全部账号；比较不区分大小写。
 *
 * @param {object[]} accounts 账号列表
 * @param {string[]} accountFamilies family 白名单
 * @returns {object[]} 过滤后的账号
 */
export function filterManagedAccounts(accounts, accountFamilies = []) {
    const list = Array.isArray(accounts) ? accounts : [];
    const families = [];
    if (Array.isArray(accountFamilies)) {
        for (const item of accountFamilies) {
            const text = textOf(item).toLowerCase();
            if (text) {
                families.push(text);
            }
        }
    }
    if (families.length === 0) {
        return list.slice();
    }
    const result = [];
    for (const account of list) {
        if (families.includes(familyOf(account).toLowerCase())) {
            result.push(account);
        }
    }
    return result;
}

/**
 * 解析 key 的 group_order 列（可能是 JSON 字符串或数组）。
 *
 * @param {unknown} value 原始值
 * @returns {string[]} 分组 id 列表
 */
function parseGroupOrder(value) {
    let list = value;
    if (typeof value === 'string') {
        try {
            list = JSON.parse(value);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(list)) {
        return [];
    }
    const result = [];
    for (const item of list) {
        const text = textOf(item);
        if (text) {
            result.push(text);
        }
    }
    return result;
}

/**
 * 管理端布尔字段归一：zcode2api 的 `/api/keys` / `/api/groups` 把 enabled 存成 SQLite 整数
 * （`1` / `0`，实测 2026-12-08 读它自己的库与接口都是 number），不是 JSON 布尔。
 * 直接写 `enabled === false` 永远不成立 → 已禁用的 key 会被当成可用、复用后照样转发，
 * 隔离静默失效。这里把 0 / false / '0' / 'false' 统一判成「已停用」。
 *
 * @param {unknown} value 原始 enabled 值
 * @returns {boolean} true = 明确停用
 */
function isDisabled(value) {
    if (value === false || value === 0) {
        return true;
    }
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        return text === '0' || text === 'false';
    }
    return false;
}

/**
 * 纯规划：输入账号 / 现有组 / 现有 key，输出要做的事（不写任何东西）。
 *
 * @param {object} input
 * @param {object[]} [input.accounts] 账号列表（管理端形状，含 family / group_id）
 * @param {object[]} [input.groups] 现有分组
 * @param {object[]} [input.keys] 现有密钥
 * @param {string[]} [input.accountFamilies] family 白名单
 * @returns {{accounts: object[], createGroups: object[], createKeys: object[], moves: object[], issues: string[]}} 计划
 */
export function planIsolation({ accounts = [], groups = [], keys = [], accountFamilies = [] } = {}) {
    const groupList = Array.isArray(groups) ? groups : [];
    const keyList = Array.isArray(keys) ? keys : [];
    const groupByName = new Map();
    for (const group of groupList) {
        const name = textOf(group?.name);
        if (!name) {
            continue;
        }
        if (!groupByName.has(name)) {
            groupByName.set(name, group);
        }
    }
    const keyByName = new Map();
    for (const key of keyList) {
        const name = textOf(key?.name);
        if (!name) {
            continue;
        }
        if (!keyByName.has(name)) {
            keyByName.set(name, key);
        }
    }
    /** 分组 id → 组内账号 id：复用同名组前确认里面只有目标号，避免两个号共用一个「单号组」 */
    const accountsByGroup = new Map();
    for (const account of Array.isArray(accounts) ? accounts : []) {
        const groupId = groupIdOf(account);
        const accountId = textOf(account?.id);
        if (!groupId || !accountId) {
            continue;
        }
        const list = accountsByGroup.get(groupId) ?? [];
        list.push(accountId);
        accountsByGroup.set(groupId, list);
    }
    const entries = [];
    const createGroups = [];
    const createKeys = [];
    const moves = [];
    const issues = [];
    const seenGroupNames = new Set();
    for (const account of filterManagedAccounts(accounts, accountFamilies)) {
        const accountId = textOf(account?.id);
        if (!accountId) {
            continue;
        }
        const groupName = groupNameOf(accountId);
        if (seenGroupNames.has(groupName)) {
            // 后缀撞车：两个号挤一个组就失去单号隔离，宁可不接管并提示
            issues.push(`账号 ${accountId} 的单号组名 ${groupName} 与其它账号重复，本轮跳过`);
            continue;
        }
        seenGroupNames.add(groupName);
        const family = familyOf(account);
        const fromGroupId = groupIdOf(account);
        const existingGroup = groupByName.get(groupName) ?? null;
        const existingKey = keyByName.get(groupName) ?? null;
        const groupId = existingGroup ? textOf(existingGroup.id) : '';
        const keyId = existingKey ? textOf(existingKey.id) : '';
        const createGroup = existingGroup === null;
        const createKey = existingKey === null;
        const moveAccount = groupId === '' || fromGroupId !== groupId;
        const fromGroupValue = fromGroupId === '' ? null : fromGroupId;
        const familyFilter = family === '' ? null : family;
        const groupValue = groupId === '' ? null : groupId;
        if (existingGroup && family && textOf(existingGroup.family_filter) && textOf(existingGroup.family_filter) !== family) {
            issues.push(`分组 ${groupName} 的 family_filter=${textOf(existingGroup.family_filter)} 与账号 family=${family} 不一致`);
        }
        /**
         * 复用已有组 / key 前必须核实「隔离仍然成立」：
         * 1) 组里只能有目标号（多了别的号，专用 key 会派到别人）；
         * 2) key 的 group_order 必须恰好只有目标组（包含别的组同样会派到别人）；
         * 3) key 必须启用，禁用 key 不能算就绪。
         * 任一条不满足就标 blocked：本轮不建、不取 secret、不移号，等人清理。
         */
        let keyBlocked = false;
        /** 被拦下的具体原因：执行阶段写失败清单用它，别把所有 blocked 都写成「group_order 不一致」 */
        let blockReason = '';
        if (existingGroup && groupId) {
            const others = (accountsByGroup.get(groupId) ?? []).filter(id => id !== accountId);
            if (others.length > 0) {
                keyBlocked = true;
                blockReason = `分组里还有其它账号 ${others.join(',')}`;
                issues.push(`分组 ${groupName} 里还有其它账号 ${others.join(',')}，跳过该号（需人工清理）`);
            }
        }
        if (existingKey) {
            if (!groupId) {
                keyBlocked = true;
                blockReason = 'key 已存在但目标分组缺失';
                issues.push(`密钥 ${groupName} 已存在但目标分组缺失，跳过该号（需人工清理）`);
            } else {
                const order = parseGroupOrder(existingKey.group_order);
                if (order.length !== 1 || order[0] !== groupId) {
                    keyBlocked = true;
                    // 多个原因叠加时用「；」连起来，日志里能一次看全
                    blockReason = blockReason ? `${blockReason}；group_order 不恰好指向目标分组` : 'group_order 不恰好指向目标分组';
                    issues.push(`密钥 ${groupName} 的 group_order 不恰好指向目标分组 ${groupId}，跳过该号（需人工清理）`);
                }
            }
            if (isDisabled(existingKey.enabled)) {
                keyBlocked = true;
                blockReason = blockReason ? `${blockReason}；密钥已禁用` : '密钥已禁用';
                issues.push(`密钥 ${groupName} 已禁用，跳过该号（需人工启用）`);
            }
        }
        entries.push({
            accountId,
            label: textOf(account?.label),
            family,
            groupName,
            keyName: groupName,
            groupId,
            keyId,
            fromGroupId: fromGroupValue,
            createGroup,
            createKey,
            moveAccount,
            /** true = 已有 key 不可靠：本轮不建、不取 secret、不移号，避免隔离静默失效 */
            blocked: keyBlocked,
            /** 被拦下的原因（空串 = 没被拦）：执行阶段写失败清单用 */
            blockedReason: keyBlocked ? blockReason : ''
        });
        // 计划里只列真正会执行的动作：blocked 的号执行阶段直接跳过（等人工清理），
        // 原来照样把建组 / 建 key / 移号列进计划，dryRun 预览会显示一堆不会发生的事。
        if (!keyBlocked) {
            if (createGroup) {
                createGroups.push({ name: groupName, familyFilter });
            }
            if (createKey) {
                createKeys.push({ name: groupName, groupName, groupId: groupValue });
            }
            if (moveAccount) {
                moves.push({ accountId, fromGroupId: fromGroupValue, toGroupId: groupValue, toGroupName: groupName });
            }
        }
    }
    return { accounts: entries, createGroups, createKeys, moves, issues };
}

/**
 * 创建单号组执行器。
 *
 * @param {object} options
 * @param {object} options.admin 管理端客户端（需 listAccounts / listGroups / listKeys / createGroup / updateAccountGroup / createKey / getKeySecret）
 * @param {Function} [options.logLine] 日志函数
 * @returns {object} 执行器
 */
export function createZcode2apiGroups({ admin, logLine = () => {} } = {}) {
    /** accountId → key 明文；只在内存，进程退出即丢 */
    const secrets = new Map();
    /** accountId → 已确认取不回明文的 keyId；key 换了才重新尝试 */
    const unrecoverable = new Map();
    /** 已打过的瞬时取密失败日志（accountId|keyId）：同一失败成功前只打一次，避免 30 秒一条 */
    const secretFailureLogged = new Set();

    /**
     * 取某账号的专用 key 明文（未就绪回空串）。
     *
     * @param {string} accountId 账号 id
     * @returns {string} 明文 key
     */
    function secretOf(accountId) {
        const value = secrets.get(textOf(accountId));
        if (typeof value === 'string') {
            return value;
        }
        return '';
    }

    /**
     * 该账号是否已被标记为 key 明文不可恢复。
     *
     * @param {string} accountId 账号 id
     * @returns {boolean} true = 不可恢复
     */
    function isUnrecoverable(accountId) {
        return unrecoverable.has(textOf(accountId));
    }

    /** 清空内存 key（停用 / 改管理端配置后重建 / 测试用） */
    function clearSecrets() {
        secrets.clear();
        unrecoverable.clear();
        // 失败去重表也一起清：换过管理端之后同一把 key 的失败要能重新记日志
        secretFailureLogged.clear();
    }

    /**
     * 拉取当前账号 / 分组 / 密钥；调用方也可直接注入（测试 / snapshot 已有读数时）。
     *
     * @param {object} input 已提供的数据
     * @returns {Promise<{accounts: object[], groups: object[], keys: object[]}>} 当前状态
     */
    async function loadState(input = {}) {
        let accounts = input.accounts;
        if (!Array.isArray(accounts)) {
            accounts = await admin.listAccounts();
        }
        let groups = input.groups;
        if (!Array.isArray(groups)) {
            groups = await admin.listGroups();
        }
        let keys = input.keys;
        if (!Array.isArray(keys)) {
            keys = await admin.listKeys();
        }
        return { accounts, groups, keys };
    }

    /**
     * 标记某账号的 key 明文不可恢复；同一 key 只记一次日志，避免每轮 sync 刷屏。
     *
     * @param {string} accountId 账号 id
     * @param {string} keyId 密钥 id
     * @param {string} reason 原因
     */
    function markUnrecoverable(accountId, keyId, reason) {
        const already = unrecoverable.get(accountId) === keyId && keyId !== '';
        unrecoverable.set(accountId, keyId);
        if (already) {
            return;
        }
        logLine('zcode2api', `单号 key（账号 ${accountId}）明文不可恢复：${reason}`);
    }

    /**
     * 确保内存里有该账号的 key 明文：新建 key 自带 secret，老 key 走 /secret 回填。
     *
     * @param {object} entry 计划条目
     * @param {string} keyId 密钥 id
     * @param {object} executed 执行结果收集器
     */
    async function hydrateSecret(entry, keyId, executed) {
        if (!keyId) {
            return;
        }
        if (secretOf(entry.accountId)) {
            return;
        }
        const known = unrecoverable.get(entry.accountId);
        if (known === keyId) {
            // 同一把 key 已确认不可恢复，本轮不再打接口
            return;
        }
        if (known && known !== keyId) {
            unrecoverable.delete(entry.accountId);
        }
        try {
            const result = await admin.getKeySecret(keyId);
            const secret = textOf(result?.secret);
            if (!secret) {
                markUnrecoverable(entry.accountId, keyId, '取回结果为空');
                executed.failures.push({ accountId: entry.accountId, action: 'getKeySecret', message: '取回结果为空' });
                return;
            }
            secrets.set(entry.accountId, secret);
            secretFailureLogged.delete(`${entry.accountId}|${keyId}`);
        } catch (error) {
            const message = messageOf(error);
            if (error?.code === 'key_not_recoverable' || message.includes('key_not_recoverable')) {
                markUnrecoverable(entry.accountId, keyId, 'key_not_recoverable');
            } else {
                const signature = `${entry.accountId}|${keyId}`;
                if (!secretFailureLogged.has(signature)) {
                    secretFailureLogged.add(signature);
                    logLine('zcode2api', `单号 key ${entry.keyName} 取回明文失败：${message}`);
                }
            }
            executed.failures.push({ accountId: entry.accountId, action: 'getKeySecret', message });
        }
    }

    /**
     * 执行单号隔离（默认真写；dryRun / manageAccounts=false 只出计划）。
     *
     * @param {object} [options]
     * @param {object[]} [options.accounts] 账号列表（不传则查管理端）
     * @param {object[]} [options.groups] 分组列表（不传则查管理端）
     * @param {object[]} [options.keys] 密钥列表（不传则查管理端）
     * @param {string[]} [options.accountFamilies] family 白名单
     * @param {boolean} [options.dryRun] 只出计划
     * @param {boolean} [options.manageAccounts] false = 只规划不写
     * @returns {Promise<object>} 计划 + 执行结果
     */
    async function ensureIsolation({
        accounts,
        groups,
        keys,
        accountFamilies = [],
        dryRun = false,
        manageAccounts = true
    } = {}) {
        const state = await loadState({ accounts, groups, keys });
        const plan = planIsolation({
            accounts: state.accounts,
            groups: state.groups,
            keys: state.keys,
            accountFamilies
        });
        const executed = { groups: [], keys: [], moves: [], failures: [] };
        if (dryRun || manageAccounts === false) {
            return { dryRun: true, ...plan, executed };
        }
        // 串行执行：建组 → 建 key（或取回旧 key 明文）→ 移号，一号失败不影响后面的号
        for (const entry of plan.accounts) {
            if (entry.blocked) {
                // 已有 key 指向不明：不建、不移、不取 secret，保持该号未就绪，等人工清理。
                // 原因用 plan 里记下的那条：可能是 group_order 不一致、key 被禁用、组里还有别的号。
                // 上一轮缓存的明文也要丢掉：key 在控制台被禁用 / 组里混进别的号之后，
                // 旧明文留在内存里 isTargetReady 仍为 true，调度器会拿它一直打，直到每单都 401。
                secrets.delete(entry.accountId);
                executed.failures.push({
                    accountId: entry.accountId,
                    action: 'keyMismatch',
                    message: `密钥 ${entry.keyName} 不可用：${entry.blockedReason || 'group_order 与目标分组不一致'}`
                });
                continue;
            }
            let groupId = entry.groupId;
            if (!groupId) {
                try {
                    const created = await admin.createGroup({
                        name: entry.groupName,
                        familyFilter: entry.family === '' ? null : entry.family
                    });
                    groupId = textOf(created?.id);
                    if (!groupId) {
                        throw new Error('建组未返回 id');
                    }
                    executed.groups.push({ accountId: entry.accountId, groupName: entry.groupName, groupId });
                } catch (error) {
                    executed.failures.push({ accountId: entry.accountId, action: 'createGroup', message: messageOf(error) });
                    continue;
                }
            }
            let keyId = entry.keyId;
            /** 本轮新建 key 时管理端回的明文：等账号真的进了单号组再进内存缓存 */
            let freshSecret = '';
            if (!keyId) {
                try {
                    const created = await admin.createKey({
                        name: entry.keyName,
                        groupOrder: [groupId],
                        modelWhitelist: [],
                        enabled: true
                    });
                    keyId = textOf(created?.id);
                    if (!keyId) {
                        throw new Error('建 key 未返回 id');
                    }
                    freshSecret = textOf(created?.secret);
                    executed.keys.push({ accountId: entry.accountId, keyName: entry.keyName, keyId });
                } catch (error) {
                    executed.failures.push({ accountId: entry.accountId, action: 'createKey', message: messageOf(error) });
                    continue;
                }
            }
            // 先把账号挪进单号组，再把 key 明文放进内存缓存：
            // key 的 group_order 只含这个组，账号没进组时用它发请求，网关侧候选池是空的。
            // 原顺序相反（先缓存 secret 再移号），移号失败（409 group_conflict 等）时
            // isTargetReady 仍为 true，调度器会一直选这个号、请求一直失败。
            if (entry.moveAccount) {
                try {
                    await admin.updateAccountGroup(entry.accountId, groupId, entry.fromGroupId);
                    executed.moves.push({ accountId: entry.accountId, fromGroupId: entry.fromGroupId, toGroupId: groupId });
                } catch (error) {
                    executed.failures.push({ accountId: entry.accountId, action: 'moveAccount', message: messageOf(error) });
                    // 没进组就不算就绪：旧 secret（如果有）也要一起丢掉，等下一轮移号成功再回填
                    secrets.delete(entry.accountId);
                    continue;
                }
            }
            if (freshSecret) {
                secrets.set(entry.accountId, freshSecret);
            } else {
                // 重启后内存缓存为空：老 key 必须回填明文；不可恢复的只记一次日志
                await hydrateSecret(entry, keyId, executed);
            }
        }
        return { dryRun: false, ...plan, executed };
    }

    return { secretOf, isUnrecoverable, clearSecrets, ensureIsolation };
}

/**
 * 便捷入口：用给定 admin 跑一轮 ensureIsolation。
 *
 * 注意：每次调用都会新建执行器，内存 key 缓存不跨调用保留；
 * 适配器必须用 createZcode2apiGroups 持有长期执行器，才能让 resolveTarget 读到 key。
 *
 * @param {object} options
 * @param {object} options.admin 管理端客户端
 * @param {Function} [options.logLine] 日志函数
 * @param {object[]} [options.accounts] 账号列表
 * @param {object[]} [options.groups] 分组列表
 * @param {object[]} [options.keys] 密钥列表
 * @param {string[]} [options.accountFamilies] family 白名单
 * @param {boolean} [options.dryRun] 只出计划
 * @param {boolean} [options.manageAccounts] false = 只规划不写
 * @returns {Promise<object>} 计划 + 执行结果
 */
export async function ensureIsolation({ admin, logLine = () => {}, ...options } = {}) {
    const executor = createZcode2apiGroups({ admin, logLine });
    return executor.ensureIsolation(options);
}
