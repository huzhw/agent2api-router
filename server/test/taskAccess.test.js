import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry, planTaskTrigger, REGISTRY_ACCESS_ID, taskKeyOf, taskLabelOf, taskRowOf } from '../src/registry.js';
import { buildRecentTaskFailsQuery, buildTaskFailInsert, taskFailRowOf } from '../src/routingStore.js';
import { ensureTaskFailAccessColumn } from '../src/db.js';

/**
 * 定时任务的接入维度（2026-12-08 多接入拆分）回归：
 * - 任务行带 accessId / scope / key，key 全局唯一（页面行 key 与手动触发都认它）；
 * - 手动触发认「agent2api::<任务名>」与裸任务名两种写法，别的接入前缀一律找不到；
 * - 失败台账写入带 access_id，读侧过滤：agent2api 含历史 NULL 行，其它接入不含；
 * - 现网旧表缺列时能幂等补列（重复执行不报错）。
 *
 * 不连真库：SQL 口径用导出的纯函数验，补列用假的 query 验。
 */

/** 任务台账里的一本书（形状与 registry 内部 taskBook 一致） */
function bookOf(label) {
    return {
        desc: `${label} 的描述`,
        descDetail: `${label} 的详细说明`,
        source: 'Agent2API 接口',
        kind: '数据同步',
        intervalSec: 60,
        nextAt: 0,
        runs: [{ at: 1000, ms: 12, ok: true, detail: '' }]
    };
}

test('任务行：带 accessId / scope / key，其余字段与顺序保持原样', () => {
    const row = taskRowOf('账号', bookOf('账号'), { running: true });
    assert.equal(row.accessId, 'agent2api');
    assert.equal(row.scope, 'access');
    assert.equal(row.key, 'agent2api::账号');
    // 原有字段一个不少、值照旧
    assert.equal(row.label, '账号');
    assert.equal(row.desc, '账号 的描述');
    assert.equal(row.descDetail, '账号 的详细说明');
    assert.equal(row.source, 'Agent2API 接口');
    assert.equal(row.kind, '数据同步');
    assert.equal(row.intervalSec, 60);
    assert.equal(row.lastAt, 1000);
    assert.equal(row.lastMs, 12);
    assert.equal(row.lastOk, true);
    assert.equal(row.lastDetail, '');
    assert.equal(row.running, true);
    assert.deepEqual(row.runs, bookOf('账号').runs);
    // 字段顺序：label → accessId → scope → key → desc …（页面按既有顺序渲染）
    assert.deepEqual(Object.keys(row).slice(0, 6), ['label', 'accessId', 'scope', 'key', 'desc', 'descDetail']);
});

test('任务行：没跑过的任务 lastAt=0 / lastOk=null，不拿 0 冒充结果', () => {
    const row = taskRowOf('对外模型', { ...bookOf('对外模型'), runs: [], nextAt: 5000 });
    assert.equal(row.lastAt, 0);
    assert.equal(row.lastMs, null);
    assert.equal(row.lastOk, null);
    assert.equal(row.nextAt, 5000);
    assert.equal(row.running, false);
});

test('任务行 key：按接入拼前缀，全局唯一（同名任务拆多家不撞）', () => {
    assert.equal(taskKeyOf('账号'), 'agent2api::账号');
    assert.equal(taskKeyOf('账号', 'zcode2api'), 'zcode2api::账号');
    // 同一批任务名，两个接入各一行：key 集合不重复
    const labels = ['渠道排序', '账号', '模型目录', '插件目录', '路由组', '池自动维护',
        '模型映射等级', '模型启停清理', '渠道图标', '余额快照', '连接数', '对外模型'];
    const keys = [];
    for (const accessId of ['agent2api', 'zcode2api']) {
        for (const label of labels) {
            keys.push(taskKeyOf(label, accessId));
        }
    }
    assert.equal(new Set(keys).size, keys.length, `key 必须全局唯一：${keys.join(',')}`);
    // 本模块的行 key 全以 agent2api:: 开头，且与 label 一一对应
    const rows = labels.map(label => taskRowOf(label, bookOf(label)));
    assert.equal(new Set(rows.map(row => row.key)).size, labels.length);
    assert.ok(rows.every(row => row.key === `agent2api::${row.label}`));
});

test('任务名解析：key 与裸任务名都能认，别的接入前缀当找不到', () => {
    // 带 key：剥出任务名
    assert.equal(taskLabelOf('agent2api::账号'), '账号');
    // 裸任务名：原样返回（老调用方）
    assert.equal(taskLabelOf('账号'), '账号');
    // 前后空白先修掉
    assert.equal(taskLabelOf('  agent2api::账号  '), '账号');
    // 别的接入的 key：不跨接入猜任务
    assert.equal(taskLabelOf('zcode2api::账号'), null);
    // 空值不炸
    assert.equal(taskLabelOf(''), '');
    assert.equal(taskLabelOf(null), '');
});

test('手动触发判定：传 key 与传裸任务名都落到同一个任务，未知任务回 unknown', () => {
    // 用假的跑法表复现 registry 内部的两张表
    const runners = new Map([['账号', { intervalSec: 60, run: async () => {} }]]);
    const running = new Set();
    const deps = {
        getRunner: (label) => runners.get(label),
        isRunning: (label) => running.has(label)
    };

    // 两种写法解析到同一个任务名，跑法也是同一份
    const byKey = planTaskTrigger('agent2api::账号', deps);
    const byLabel = planTaskTrigger('账号', deps);
    assert.equal(byKey.reason, 'started');
    assert.equal(byLabel.reason, 'started');
    assert.equal(byKey.label, '账号');
    assert.equal(byLabel.label, '账号');
    assert.equal(byKey.entry, byLabel.entry, '两种写法找到同一个 runner');

    // 正在跑：两种写法都回 running
    running.add('账号');
    assert.equal(planTaskTrigger('agent2api::账号', deps).reason, 'running');
    assert.equal(planTaskTrigger('账号', deps).reason, 'running');
    running.clear();

    // 未知任务：裸名与 key 两种写法都回 unknown
    assert.deepEqual(planTaskTrigger('不存在的任务', deps), { reason: 'unknown' });
    assert.deepEqual(planTaskTrigger('agent2api::不存在的任务', deps), { reason: 'unknown' });
    // 别的接入的 key：本模块没有它的任务
    assert.deepEqual(planTaskTrigger('zcode2api::账号', deps), { reason: 'unknown' });
});

test('runTaskNow：registry 实例对外口径不变（unknown / 空任务名）', () => {
    // 只建实例、不调 start()：不会连网关，也不会登记任何跑法
    const registry = createRegistry({ gateway: { baseUrl: 'http://127.0.0.1:1' }, sync: {} });
    assert.deepEqual(registry.runTaskNow('不存在的任务'), { ok: false, reason: 'unknown' });
    assert.deepEqual(registry.runTaskNow('agent2api::不存在的任务'), { ok: false, reason: 'unknown' });
    assert.deepEqual(registry.runTaskNow(''), { ok: false, reason: 'unknown' });
    assert.deepEqual(registry.runTaskNow('zcode2api::账号'), { ok: false, reason: 'unknown' });
});

test('失败台账写入：带 access_id，task 截 64、message 截 1000', () => {
    const withAccess = buildTaskFailInsert('账号', '网关超时', 'agent2api');
    assert.match(withAccess.sql, /INSERT INTO router_task_fail \(task, access_id, message, at\)/);
    assert.deepEqual(withAccess.params, ['账号', 'agent2api', '网关超时']);

    // 不传接入：存 NULL（只有历史行才该是 NULL）
    assert.deepEqual(buildTaskFailInsert('账号', '网关超时').params, ['账号', null, '网关超时']);
    assert.deepEqual(buildTaskFailInsert('账号', '网关超时', null).params, ['账号', null, '网关超时']);
    assert.deepEqual(buildTaskFailInsert('账号', '网关超时', undefined).params, ['账号', null, '网关超时']);

    // 超长截断：task 64 / access_id 32 / message 1000
    const long = buildTaskFailInsert('a'.repeat(100), 'b'.repeat(2000), 'c'.repeat(40));
    assert.equal(long.params[0].length, 64);
    assert.equal(long.params[1].length, 32);
    assert.equal(long.params[2].length, 1000);
});

test('失败台账查询：agent2api 含历史 NULL 行，其它接入不含，不给接入返回全部', () => {
    const all = buildRecentTaskFailsQuery(20);
    assert.equal(/\bWHERE\b/.test(all.sql), false, '不给接入时不加 WHERE');
    assert.deepEqual(all.params, [20]);

    const a2a = buildRecentTaskFailsQuery(10, { accessId: 'agent2api' });
    assert.match(a2a.sql, /\(access_id = \? OR access_id IS NULL\)/);
    assert.deepEqual(a2a.params, ['agent2api', 10]);

    const z2a = buildRecentTaskFailsQuery(10, { accessId: 'zcode2api' });
    assert.match(z2a.sql, /WHERE access_id = \?/);
    assert.equal(/IS NULL/.test(z2a.sql), false, '别的接入不能把历史 NULL 行算进来');
    assert.deepEqual(z2a.params, ['zcode2api', 10]);

    // 非法 limit 回落 20，不让 NaN 进 SQL
    assert.deepEqual(buildRecentTaskFailsQuery('abc').params, [20]);
    assert.deepEqual(buildRecentTaskFailsQuery(0).params, [20]);
});

test('失败台账读数：库里 NULL 的 access_id 对外按 agent2api 报（只读兜底）', () => {
    assert.deepEqual(
        taskFailRowOf({ task: '账号', message: '超时', at: '2026-12-08 10:00:00', accessId: null }),
        { task: '账号', message: '超时', at: '2026-12-08 10:00:00', accessId: 'agent2api' }
    );
    // 有值的原样带回
    assert.equal(
        taskFailRowOf({ task: '账号', message: '超时', at: '2026-12-08 10:00:00', accessId: 'zcode2api' }).accessId,
        'zcode2api'
    );
    // 缺字段也不炸
    assert.equal(taskFailRowOf(undefined).accessId, 'agent2api');
});

/**
 * 假的信息库：模拟「旧表已存在但没有 access_id 列、没有新索引」。
 * 记录执行过的 DDL，用于断言补列逻辑真的动手了、且重复执行不再动手。
 */
function makeFakeSchema({ hasColumn = false, hasIndex = false, failOn = '' } = {}) {
    const state = {
        columns: new Set(['id', 'task', 'message', 'at']),
        indexes: new Set(['PRIMARY', 'idx_router_task_fail']),
        ddl: [],
        failOn
    };
    if (hasColumn) {
        state.columns.add('access_id');
    }
    if (hasIndex) {
        state.indexes.add('idx_router_task_fail_access');
    }
    const query = async (sql, params) => {
        if (state.failOn && sql.includes(state.failOn)) {
            throw new Error(`模拟失败：${state.failOn}`);
        }
        if (/information_schema\.COLUMNS/.test(sql)) {
            assert.equal(params[0], 'daily_panel');
            assert.equal(params[1], 'router_task_fail');
            return [[...state.columns].map(name => ({ COLUMN_NAME: name }))];
        }
        if (/information_schema\.STATISTICS/.test(sql)) {
            return [[...state.indexes].map(name => ({ INDEX_NAME: name }))];
        }
        state.ddl.push(sql);
        if (/ADD COLUMN access_id/.test(sql)) {
            state.columns.add('access_id');
        }
        if (/ADD INDEX idx_router_task_fail_access/.test(sql)) {
            state.indexes.add('idx_router_task_fail_access');
        }
        return [[]];
    };
    return { state, query };
}

test('补列：旧表缺列缺索引时补上，放在 task 之后', async () => {
    const { state, query } = makeFakeSchema();
    const logs = [];
    const result = await ensureTaskFailAccessColumn({
        query,
        database: 'daily_panel',
        log: (scope, message) => logs.push(`${scope}:${message}`)
    });
    assert.equal(result.columnAdded, true);
    assert.equal(result.indexAdded, true);
    assert.equal(result.error, undefined);
    assert.ok(state.columns.has('access_id'));
    assert.ok(state.indexes.has('idx_router_task_fail_access'));
    const addColumn = state.ddl.find(sql => /ADD COLUMN/.test(sql));
    assert.match(addColumn, /AFTER task/);
    assert.match(addColumn, /VARCHAR\(32\) NULL/);
    assert.equal(state.ddl.length, 2, '一次补列 + 一次补索引');
    assert.equal(logs.length, 2);
});

test('补列：已是最新表时不动手（幂等），重复执行不报错', async () => {
    const { state, query } = makeFakeSchema({ hasColumn: true, hasIndex: true });
    const first = await ensureTaskFailAccessColumn({ query, database: 'daily_panel', log: () => {} });
    const second = await ensureTaskFailAccessColumn({ query, database: 'daily_panel', log: () => {} });
    assert.equal(first.columnAdded, false);
    assert.equal(first.indexAdded, false);
    assert.equal(second.columnAdded, false);
    assert.equal(second.indexAdded, false);
    assert.deepEqual(state.ddl, [], '不缺就一条 DDL 都不发');
});

test('补列：补过一次后再跑一轮不重复补（模拟重启）', async () => {
    const { state, query } = makeFakeSchema();
    const first = await ensureTaskFailAccessColumn({ query, database: 'daily_panel', log: () => {} });
    assert.equal(first.columnAdded, true);
    const ddlAfterFirst = state.ddl.length;
    const second = await ensureTaskFailAccessColumn({ query, database: 'daily_panel', log: () => {} });
    assert.equal(second.columnAdded, false);
    assert.equal(second.indexAdded, false);
    assert.equal(state.ddl.length, ddlAfterFirst, '重启再跑一轮不再发 DDL');
});

test('补列：数据库报错只记日志不抛（不阻塞启动）', async () => {
    const { query } = makeFakeSchema({ failOn: 'ADD COLUMN' });
    const logs = [];
    const result = await ensureTaskFailAccessColumn({
        query,
        database: 'daily_panel',
        log: (scope, message) => logs.push(`${scope}:${message}`)
    });
    assert.equal(result.columnAdded, false);
    assert.ok(result.error, '错误原因带回给调用方');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /补列失败/);
});

test('接入常量：本模块任务全归 agent2api', () => {
    assert.equal(REGISTRY_ACCESS_ID, 'agent2api');
});
