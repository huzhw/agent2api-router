import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelState } from '../src/channelState.js';
import { buildKey, parseKey, KINDS, createStatePersistence } from '../src/statePersistence.js';

/** 测试用路由参数 */
const config = { routing: { switchLockSec: 20, rateLimitEscalateWindowSec: 3600 } };

test('键编码：特殊字符片段不会串键，parseKey 能还原', () => {
    // provider / 账号 / 模型带冒号或中文：encodeURIComponent 编进键名，解析时原样还原
    const key = buildKey(KINDS.ACCOUNT_COOLDOWN, ['AutoClaw:国内版', 'acct-custom-a']);
    assert.ok(key.startsWith('cool:'), '键以分类开头');
    assert.ok(!key.includes('AutoClaw:'), '片段里的冒号必须被编码，否则解析串键');
    const parsed = parseKey(key);
    assert.equal(parsed.kind, KINDS.ACCOUNT_COOLDOWN);
    assert.deepEqual(parsed.parts, ['AutoClaw:国内版', 'acct-custom-a']);
});

test('键解析：不认识的分类与残缺键返回 null', () => {
    assert.equal(parseKey('unknown:p:a'), null);
    assert.equal(parseKey('cool'), null);
    assert.notEqual(parseKey(buildKey(KINDS.CHANNEL_BACKOFF, ['p'])), null);
});

test('键解析：片段带非法百分号编码只丢这一条，不抛错连累整轮恢复', () => {
    // 手工塞进 Redis 的坏键（%E4%B8 是不完整编码）不该让 SCAN 恢复整体中断
    assert.equal(parseKey('cool:bad%E4%B8:acc'), null);
    assert.equal(parseKey('cool:ok%20provider:acc')?.parts[0], 'ok provider');
});

/**
 * 键片段带孤立代理字符（JSON 里的 "\ud800"，上游目录 / 账号名可能有）时不能抛 URIError。
 * encodeURIComponent 对孤立代理直接抛错，而写穿是 fire-and-forget 的钩子，
 * 异常会从 channelState 的失败处理（那里没有 try）穿透成未捕获异常。
 */
test('键编码：孤立代理字符不抛错，编成 U+FFFD 而不是让写穿炸掉', () => {
    const key = buildKey(KINDS.ACCOUNT_COOLDOWN, ['p', 'acct-\uD800']);
    assert.equal(typeof key, 'string');
    assert.deepEqual(parseKey(key)?.parts, ['p', 'acct-\uFFFD']);
});

/**
 * keyPrefix 配成空值时回落默认前缀。
 * 空前缀会让 SCAN MATCH '*' 扫到共享实例上别的系统的键（红线是只碰 a2a:router:），
 * 写穿键也会落到裸键名上与本机其它程序撞名。
 */
test('前缀兜底：keyPrefix 空值 / 空白回落 a2a:router:，正常值原样用', () => {
    const logs = [];
    const logLine = (scope, message) => logs.push(message);
    // 不建真实连接：enabled=false 时只读 info()，不会 new Redis
    const blank = createStatePersistence({ redis: { enabled: false, keyPrefix: '' }, logLine });
    assert.equal(blank.info().keyPrefix, 'a2a:router:');
    const spaces = createStatePersistence({ redis: { enabled: false, keyPrefix: '   ' }, logLine });
    assert.equal(spaces.info().keyPrefix, 'a2a:router:');
    const custom = createStatePersistence({ redis: { enabled: false, keyPrefix: 'x:y:' }, logLine });
    assert.equal(custom.info().keyPrefix, 'x:y:', '正常值原样保留');
    assert.equal(custom.info().mode, 'disabled');
});

test('恢复：过期条目丢弃、未过期灌回、同键取更晚', () => {
    const state = createChannelState(config);
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        { kind: 'cool', parts: ['p', 'a'], value: now + 60000 },
        { kind: 'cool', parts: ['p', 'a'], value: now + 120000 },
        { kind: 'cool', parts: ['p', 'b'], value: now - 1000 },
        { kind: 'chan', parts: ['p'], value: now + 5000 },
        { kind: 'chan', parts: ['q'], value: now - 5000 },
        { kind: 'mexcl', parts: ['p', 'glm-53-flash'], value: now + 30000 },
        { kind: 'feat', parts: ['p', 'a', 'tools'], value: now + 30000 }
    ], now);
    // 两条 cool（b 过期）+ 一条 chan（q 过期）+ mexcl + feat = 5
    assert.equal(restored, 5);
    assert.equal(state.accountCooldownUntil('p', 'a'), now + 120000, '同键取更晚');
    assert.equal(state.accountCooldownUntil('p', 'b'), 0, '过期的冷却不灌回');
    assert.equal(state.isChannelCooling('p', now), true);
    assert.equal(state.isChannelCooling('q', now), false, '过期的渠道退避不灌回');
    assert.equal(state.isModelExcluded('p', 'glm-53-flash', now), true);
    assert.equal(state.isFeatureBlocked('p', 'a', 'tools', now), true);
});

test('恢复：号×模型排除从 Redis 灌回，过期丢弃', () => {
    const state = createChannelState(config);
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        { kind: 'amexcl', parts: ['doubaowork', 'acct-1', 'person-qwen4-max'], value: now + 3600000 },
        { kind: 'amexcl', parts: ['doubaowork', 'acct-2', 'person-qwen4-max'], value: now - 1000 }
    ], now);
    assert.equal(restored, 1, '只灌未过期的那条');
    assert.equal(state.isAccountModelExcluded('doubaowork', 'acct-1', 'person-qwen4-max', now), true);
    assert.equal(state.isAccountModelExcluded('doubaowork', 'acct-2', 'person-qwen4-max', now), false);
});

test('恢复：429 升级计数只留统计时长内记录，与已有计数合并去重', () => {
    const state = createChannelState(config);
    const now = Date.now();
    // 先在内存里撞一次（写穿钩子未接，纯内存计数）
    state.noteRateLimit('p', 'a1', now - 60000);
    // Redis 里恢复出两条：一条统计时长内新的、一条早过期的
    const restored = state.restoreFromPersistence([
        { kind: 'strike', parts: ['p'], value: [{ at: now - 30000, accountId: 'a2' }, { at: now - 7200000, accountId: 'a1' }] }
    ], now);
    assert.equal(restored, 1);
    assert.equal(state.rateLimitStrikesOf('p', now), 2, '过期记录丢弃，时长内与已有合并');
});

test('恢复：旧格式 429 计数（纯时间戳数组）照常恢复，账号数按 0 算', () => {
    const state = createChannelState(config);
    const now = Date.now();
    // 改造前 Redis 里存的是纯毫秒时间戳数组
    const restored = state.restoreFromPersistence([
        { kind: 'strike', parts: ['p'], value: [now - 30000, now - 20000] }
    ], now);
    assert.equal(restored, 1);
    assert.equal(state.rateLimitStrikesOf('p', now), 2, '旧格式照常恢复计数');
    const hit = state.rateLimitStrikesSnapshot(now).find(item => item.provider === 'p');
    assert.equal(hit.accounts, 0, '旧格式没有账号信息，不计入账号数');
});

test('写穿钩子：冷却 / 退避 / 升级 / 特性 / 排除五种写入都调到持久化层', () => {
    const calls = [];
    const persistence = {
        saveAccountCooldown: (...args) => calls.push(['cool', args]),
        saveChannelBackoff: (...args) => calls.push(['chan', args]),
        saveRateLimitStrikes: (...args) => calls.push(['strike', args]),
        saveFeatureBlock: (...args) => calls.push(['feat', args]),
        saveModelExclusion: (...args) => calls.push(['mexcl', args]),
        saveAccountModelExclusion: (...args) => calls.push(['amexcl', args]),
        saveActiveAccount: (...args) => calls.push(['act', args]),
        saveSwitchLock: (...args) => calls.push(['slock', args])
    };
    const state = createChannelState(config, persistence);
    const now = Date.now();
    state.cooldownAccount('p', 'a', 60, '', now);
    state.backoffChannel('p', 10, '', now);
    state.noteRateLimit('p', 'a', now);
    state.blockFeature('p', 'a', 'tools', 60, '', now);
    state.excludeModel('p', 'glm-53-flash', 60, '', now);
    state.excludeAccountModel('p', 'a', 'glm-53-flash', 3600, '403 号×模型权限受限', now);
    const kinds = calls.map(call => call[0]);
    assert.deepEqual(kinds, ['cool', 'chan', 'strike', 'feat', 'mexcl', 'amexcl']);
    // 号×模型排除的键是三段：渠道 / 账号 / 模型
    assert.deepEqual(calls[5][1].slice(0, 3), ['p', 'a', 'glm-53-flash']);
    // 只延长不缩短期：更短的冷却不触发写穿
    const after = calls.length;
    state.cooldownAccount('p', 'a', 10, '', now);
    assert.equal(calls.length, after, '更短的冷却不该写 Redis');
});

test('写穿钩子：激活 / 换号把活跃号与换号锁成对写入持久化层', () => {
    const calls = [];
    const persistence = {
        saveActiveAccount: (...args) => calls.push(['act', args]),
        saveSwitchLock: (...args) => calls.push(['slock', args])
    };
    const state = createChannelState(config, persistence);
    const now = Date.now();
    state.activate('p', 'a', now);
    assert.deepEqual(calls.map(call => call[0]), ['act', 'slock'], '激活时先写号再写锁');
    assert.equal(calls[0][1][0], 'p');
    assert.equal(calls[0][1][1], 'a');
    assert.equal(calls[1][1][1], now + 20 * 1000, '锁截止时刻 = 激活时刻 + switchLockSec');
    // 锁释放后换号：completeSwitch 同样成对写
    assert.equal(state.beginSwitch('p', now + 20 * 1000), true);
    state.completeSwitch('p', 'b', now + 20 * 1000);
    assert.deepEqual(calls.map(call => call[0]), ['act', 'slock', 'act', 'slock']);
    assert.equal(calls[2][1][1], 'b');
});

test('恢复：活跃号与换号锁成对灌回，账号已删整对丢弃，锁没有号不灌', () => {
    const state = createChannelState(config);
    const now = Date.now();
    // p 号在、q 号已删（账号清单非空且没有它）、r 只有锁没有号
    const accountExists = (provider, accountId) => !(provider === 'q' && accountId === 'gone');
    const restored = state.restoreFromPersistence([
        { kind: 'act', parts: ['p'], value: 'a' },
        { kind: 'slock', parts: ['p'], value: now + 60000 },
        { kind: 'act', parts: ['q'], value: 'gone' },
        { kind: 'slock', parts: ['q'], value: now + 60000 },
        { kind: 'slock', parts: ['r'], value: now + 60000 }
    ], now, { accountExists });
    // p 号 + p 锁 = 2；q 号删了整对丢；r 锁没号不灌
    assert.equal(restored, 2);
    assert.equal(state.stateOf('p').activeAccountId, 'a');
    assert.equal(state.isSwitchLocked('p', now), true);
    assert.equal(state.stateOf('q').activeAccountId, null, '账号已删的号不恢复');
    assert.equal(state.isSwitchLocked('q', now), false, '账号已删的锁不恢复');
    assert.equal(state.isSwitchLocked('r', now), false, '没有活跃号的锁丢弃');
});

test('恢复：账号清单还没同步（未知）时不误杀活跃号', () => {
    const state = createChannelState(config);
    const now = Date.now();
    // 调用方约定：清单为空回 true（未知 ≠ 已删）
    const restored = state.restoreFromPersistence([
        { kind: 'act', parts: ['p'], value: 'a' },
        { kind: 'slock', parts: ['p'], value: now + 5000 }
    ], now, { accountExists: () => true });
    assert.equal(restored, 2);
    assert.equal(state.stateOf('p').activeAccountId, 'a');
    assert.equal(state.isSwitchLocked('p', now), true);
});

test('恢复：锁过期不灌，同渠道锁取更晚', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.restoreFromPersistence([
        { kind: 'act', parts: ['p'], value: 'a' },
        { kind: 'slock', parts: ['p'], value: now + 3000 },
        { kind: 'slock', parts: ['p'], value: now + 8000 }
    ], now);
    assert.equal(state.stateOf('p').switchLockUntil, now + 8000);
    const expired = createChannelState(config);
    const count = expired.restoreFromPersistence([
        { kind: 'act', parts: ['p'], value: 'a' },
        { kind: 'slock', parts: ['p'], value: now - 1000 }
    ], now);
    assert.equal(count, 1, '只有号灌回，过期锁不算');
    assert.equal(expired.isSwitchLocked('p', now), false);
});

test('不带持久化层（老调用方式）照常工作', () => {
    const state = createChannelState(config);
    const now = Date.now();
    state.cooldownAccount('p', 'a', 60, now);
    assert.equal(state.accountCooldownUntil('p', 'a'), now + 60000);
});

test('键编码：图片屏蔽分类可往返', () => {
    const key = buildKey(KINDS.VISION_BLOCK, ['p', 'm1']);
    assert.equal(key, 'novis:p:m1');
    assert.deepEqual(parseKey(key), { kind: KINDS.VISION_BLOCK, parts: ['p', 'm1'] });
});

test('恢复：图片屏蔽条目按值灌回，过期丢弃', () => {
    const state = createChannelState(config);
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        { kind: 'novis', parts: ['p', 'm1'], value: { until: now + 60000, reason: '图片上传失败' } },
        { kind: 'novis', parts: ['p', '*'], value: now + 30000 },
        { kind: 'novis', parts: ['q', 'm1'], value: now - 1000 }
    ], now);
    assert.equal(restored, 2, '两条未过期的灌回，过期的丢弃');
    assert.equal(state.isVisionBlocked('p', 'm1', now), true);
    assert.equal(state.isVisionBlocked('p', 'other-model', now), true, '渠道级（*）恢复后覆盖所有模型');
    assert.equal(state.isVisionBlocked('q', 'm1', now), false, '过期的图片屏蔽不灌回');
    const hit = state.restrictions(now).vision.find(item => item.provider === 'p' && item.model === 'm1');
    assert.equal(hit?.reason, '图片上传失败');
});

test('键编码：上下文上限分类可往返', () => {
    const key = buildKey(KINDS.CONTEXT_CAP, ['p', 'm1']);
    assert.equal(key, 'ctxcap:p:m1');
    assert.deepEqual(parseKey(key), { kind: KINDS.CONTEXT_CAP, parts: ['p', 'm1'] });
});

test('恢复：上下文上限带 tokens 灌回，过期丢弃', () => {
    const state = createChannelState(config);
    const now = Date.now();
    const restored = state.restoreFromPersistence([
        { kind: 'ctxcap', parts: ['p', 'm1'], value: { until: now + 60000, reason: '参数不兼容', tokens: 120000 } },
        { kind: 'ctxcap', parts: ['q', 'm1'], value: { until: now - 1000, reason: '', tokens: 120000 } }
    ], now);
    assert.equal(restored, 1, '过期的上下文上限不灌回');
    assert.equal(state.isContextCapped('p', 'm1', 130000, now), true);
    assert.equal(state.isContextCapped('p', 'm1', 110000, now), false);
    assert.equal(state.isContextCapped('q', 'm1', 130000, now), false);
    assert.equal(state.contextCapOf('p', 'm1', now)?.tokens, 120000);
});
