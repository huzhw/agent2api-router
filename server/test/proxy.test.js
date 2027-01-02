import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isMissingGroupResponse, publicModelCapabilities, shouldPunishChannel, maskPhoneInText, normalizeDuplicateReasoning, streamFrameHasProgress, isCommentOnlySseChunk } from '../src/proxy.js';
import { createWaitQueue } from '../src/waitQueue.js';
import { FIXED_FAILURE_SEC } from '../../shared/failureDurations.js';

/**
 * 缺组识别回归（2026-12-01）：
 * 网关对不存在的 acct-* 单号组回 404 + model_not_found，router 要按「换渠道重试」
 * 处理，不能当客户端 404 原样透传。只认这三条同时成立。
 */
test('缺组识别：404 + model_not_found + acct-* 才算', () => {
    const body = JSON.stringify({ error: { code: 'model_not_found', message: '模型不存在: acct-x' } });
    assert.equal(isMissingGroupResponse(404, body, 'acct-autoclaw-glm-abc'), true);
    // 非 acct-* 的 404 不是缺组（虽然 router 目前只发 acct-*，仍按前缀收窄）
    assert.equal(isMissingGroupResponse(404, body, 'glm-5.3-flash'), false);
    // 状态码 / 错误码 / 响应体任一不满足都不算
    assert.equal(isMissingGroupResponse(400, body, 'acct-x'), false);
    assert.equal(isMissingGroupResponse(404, JSON.stringify({ error: { code: 'other' } }), 'acct-x'), false);
    assert.equal(isMissingGroupResponse(404, 'oops', 'acct-x'), false);
});

/**
 * 对外模型能力位（2026-12-01）：
 * 网关把池组条目标成不支持工具调用，但成员逐个判是支持的，客户端照它关掉工具就亏了。
 * 工具位与图片位都按成员并集（选路会筛掉接不了图的条目）；目录没同步完时回落网关条目。
 */
test('能力位自算：工具位取并集（一个成员支持即可），不再照抄网关的 false', () => {
    const members = [
        { supportsToolCall: true, supportsImages: true },
        { supportsToolCall: false, supportsImages: true }
    ];
    const gateway = { supports_tool_call: false, supports_images: false };
    const result = publicModelCapabilities(members, gateway);
    assert.equal(result.toolCall, true, '任一成员支持工具 = 对外声明支持');
    assert.equal(result.images, true, '有两个能接图的成员，对外就声明支持');
});

test('能力位自算：工具人工三态参与对外声明', () => {
    const members = [{ provider: 'a', id: 'm1', supportsToolCall: false }];
    const manualOn = publicModelCapabilities(members, {}, null, entry => entry.provider === 'a');
    assert.equal(manualOn.toolCall, true, '人工支持工具覆盖目录 false');

    const manualOff = publicModelCapabilities(members, {}, null, () => false);
    assert.equal(manualOff.toolCall, false, '人工不支持工具时对外不声明');
});

test('能力位自算：图片位取并集（还有一条能接图就声明支持）', () => {
    const members = [
        { supportsToolCall: true, supportsImages: true },
        { supportsToolCall: true, supportsImages: false }
    ];
    const result = publicModelCapabilities(members, { supports_tool_call: false, supports_images: true });
    assert.equal(result.images, true, '不能因为池里混了无视觉渠道就把整组能力关掉');
    assert.equal(result.toolCall, true);
});

test('能力位自算：人工名单 / 运行时屏蔽的成员不计入图片位', () => {
    const members = [
        { provider: 'a', id: 'm1', supportsToolCall: true, supportsImages: true },
        { provider: 'b', id: 'm2', supportsToolCall: true, supportsImages: true }
    ];
    const gateway = { supports_tool_call: false, supports_images: false };
    // a 在无视觉名单 / 图片屏蔽期：只剩 b 能接图，仍然声明支持
    assert.equal(publicModelCapabilities(members, gateway, entry => entry.provider !== 'a').images, true);
    // 全被挡：对外回落 false（客户端暂时不贴图，好过发出去全失败）
    assert.equal(publicModelCapabilities(members, gateway, () => false).images, false);
});

test('能力位自算：目录没同步完（无成员条目）回落网关条目，不瞎报', () => {
    const result = publicModelCapabilities([], { supports_tool_call: true, supports_images: false });
    assert.equal(result.toolCall, true);
    assert.equal(result.images, false);
});

/**
 * 排队公平性（2026-12-01）：
 * 队列里已经有人等位置时，新来的请求不许抢在等待者前面直接选路。
 * 判据：第二个请求进来后，调度器只被第一个请求调过一次。
 */
test('排队公平：队列有人时新请求排到队尾，不插队直接选路', async () => {
    let selectCalls = 0;
    const scheduler = {
        select() {
            selectCalls += 1;
            return null; // 永远选不到路 → 一律进队列
        }
    };
    const waitQueue = createWaitQueue({ tickMs: 1000 });
    const handlers = {};
    const app = {
        get(path, handler) {
            handlers[`GET ${path}`] = handler;
        },
        post(path, handler) {
            handlers[`POST ${path}`] = handler;
        }
    };
    const { registerProxy } = await import('../src/proxy.js');
    registerProxy({
        app,
        config: { routing: { queueTimeoutSec: 0.05, queueMaxDepthPerChannel: 20, overflowPolicy: 'queue', proxyAttempts: 1 } },
        registry: { getPools: () => [], state: { accounts: [] } },
        scheduler,
        channelState: {},
        store: { record() {} },
        switchLog: { record() {} },
        waitQueue
    });
    const request = { body: { model: 'pool-model', messages: [] }, headers: {} };
    const reply = {
        code() {
            return reply;
        },
        header() {
            return reply;
        },
        send() {
            return reply;
        }
    };

    const first = handlers['POST /v1/chat/completions'](request, reply);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(waitQueue.depth(), 1, '第一个请求应已排队');
    assert.equal(selectCalls, 1);

    const second = handlers['POST /v1/chat/completions'](request, reply);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(waitQueue.depth(), 2, '第二个请求也应排队');
    assert.equal(selectCalls, 1, '队列有人时新请求不该再选路（那是插队）');

    await Promise.all([first, second]);
    waitQueue.stop();
});

/**
 * 候选梯队（第二梯队）：
 * 正常渠道繁忙时（select 返回 null / 没号 / 换号锁拿不到）立刻用候选渠道接，
 * 不等队列满 20、不等排队 45 秒、不等请求失败；请求流水带 candidate 标记。
 */
test('候选梯队：正常渠道接不住时立刻改用候选，不等排队', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
            return { id: 'x', usage: {} };
        },
        async text() {
            return '';
        }
    });
    try {
        const calls = [];
        const scheduler = {
            select(options = {}) {
                const tier = options.channelTier ?? 'normal';
                calls.push(tier);
                if (tier === 'candidate') {
                    return pickedOf('agent2api::zcode-plugin');
                }
                return null; // 正常梯队：并发满 / 没号
            }
        };
        const records = [];
        const { handlers } = await registerTestProxy({
            scheduler,
            records,
            // 接入层目标：绕开网关 Key 文件（单测环境没有那份凭据）
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'agent2api',
                    channelId: 'zcode-plugin',
                    baseUrl: 'http://candidate.local:13001',
                    apiKey: 'k',
                    outboundModel: 'glm-5.3-flash-upstream',
                    headers: {}
                })
            },
            routing: { candidateProviders: ['zcode'], overflowPolicy: 'queue', queueTimeoutSec: 60 }
        });
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            reply
        );
        assert.deepEqual(calls, ['normal', 'candidate'], '先正常梯队，接不住立刻试候选（没有排队等待）');
        assert.equal(records.length, 1, '候选承接后落一条请求流水');
        assert.equal(records[0].provider, 'agent2api::zcode-plugin', '由候选渠道承接');
        assert.equal(records[0].candidate, true, '请求流水带 candidate 标记');
        assert.equal(records[0].status, 200, '候选渠道正常返回');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('备选梯队：正常与候选都接不住时立刻改用备选，不等排队', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
            return { id: 'x', usage: {} };
        },
        async text() {
            return '';
        }
    });
    try {
        const calls = [];
        const scheduler = {
            select(options = {}) {
                const tier = options.channelTier ?? 'normal';
                calls.push(tier);
                if (tier === 'backup') {
                    return pickedOf('agent2api::zcode-plugin');
                }
                return null; // 正常与候选梯队都接不住
            }
        };
        const records = [];
        const { handlers } = await registerTestProxy({
            scheduler,
            records,
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'agent2api',
                    channelId: 'zcode-plugin',
                    baseUrl: 'http://backup.local:13001',
                    apiKey: 'k',
                    outboundModel: 'glm-5.3-flash-upstream',
                    headers: {}
                })
            },
            routing: { candidateProviders: ['custom-cand'], backupProviders: ['zcode'], overflowPolicy: 'queue', queueTimeoutSec: 60 }
        });
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            reply
        );
        assert.deepEqual(
            calls,
            ['normal', 'candidate', 'backup'],
            '正常 → 候选 → 备选逐级顺延（没有排队等待）'
        );
        assert.equal(records.length, 1, '备选承接后落一条请求流水');
        assert.equal(records[0].provider, 'agent2api::zcode-plugin', '由备选渠道承接');
        assert.equal(records[0].backup, true, '请求流水带 backup 标记');
        assert.equal(records[0].candidate, undefined, '备选承接不算候选');
        assert.equal(records[0].status, 200, '备选渠道正常返回');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

/**
 * 换号锁的渠道惩罚判据（2026-12-03）：
 * applyFailureDecision 原来无条件加换号锁，客户端参数错（400/404，不重试不冷却）
 * 也会把整条渠道锁 10 分钟。纯客户端错误不该罚渠道。
 */
test('渠道惩罚判据：纯客户端错误不罚，渠道侧失败照罚', () => {
    // 400 / 404：不重试、不冷却、不排除 —— 不罚
    const badRequest = { kind: 'badRequest', retryable: false, accountCooldownSec: null, channelBackoffSec: null, featureBlock: null, modelExcludeSec: null, visionBlockSec: null, passthrough: true };
    assert.equal(shouldPunishChannel(badRequest), false, '客户端发错参数不该锁渠道');

    // 429：冷却账号 —— 罚（锁期内同渠道不换号）
    const rateLimit = { kind: 'rateLimit', retryable: true, accountCooldownSec: 1800, channelBackoffSec: null, featureBlock: null, modelExcludeSec: null, visionBlockSec: null, passthrough: false };
    assert.equal(shouldPunishChannel(rateLimit), true, '429 该罚');

    // 5xx：渠道退避 —— 罚
    const serverError = { kind: 'serverError', retryable: true, accountCooldownSec: null, channelBackoffSec: 10, featureBlock: null, modelExcludeSec: null, visionBlockSec: null, passthrough: true };
    assert.equal(shouldPunishChannel(serverError), true, '5xx 该罚');

    // 特性限制：打工具标记 —— 罚（标记就是渠道侧动作）
    const feature = { kind: 'feature', retryable: true, accountCooldownSec: null, channelBackoffSec: null, featureBlock: 'tools', modelExcludeSec: null, visionBlockSec: null, passthrough: false };
    assert.equal(shouldPunishChannel(feature), true, '特性限制该罚');

    // 号×模型权限受限：带组合排除，判据上算渠道侧动作；
    // 但 applyFailureDecision 对这条 kind 单独跳过 lockSwitch —— 先允许本单在同渠道换号，
    // 号穷尽后靠选路自然换到别的渠道（见 proxy.js 里那段注释）
    const modelRestricted = {
        kind: 'modelRestricted', retryable: true, accountCooldownSec: null, channelBackoffSec: null,
        featureBlock: null, modelExcludeSec: null, accountModelExcludeSec: 86400, visionBlockSec: null, passthrough: false
    };
    assert.equal(shouldPunishChannel(modelRestricted), true, '号×模型排除是渠道侧动作');
});

/**
 * SSE 直通的背压（2026-12-03）：
 * raw.write() 返回 false 表示客户端收不过来。原来的写法不看返回值，
 * 上游数据会全量积压在 Node 写缓冲里（挂反代 / 弱网客户端 = 内存膨胀点）。
 * 正确做法：write 返回 false 就暂停读上游，等 'drain' 再继续。
 */
test('SSE 背压：客户端读不动时暂停读上游，等 drain 再续', async () => {
    const { EventEmitter } = await import('node:events');
    const { Writable } = await import('node:stream');

    // 假的上游：一次给 4 块数据
    const chunks = [
        new TextEncoder().encode('data: {"i":1}\n\n'),
        new TextEncoder().encode('data: {"i":2}\n\n'),
        new TextEncoder().encode('data: {"i":3}\n\n'),
        new TextEncoder().encode('data: {"i":4}\n\n')
    ];
    let served = 0;
    const originalFetch = globalThis.fetch;
    // readGatewayKey 先读凭据文件再发请求：给个环境变量，免得测试去读真凭据
    process.env.AGENT2API_API_KEY = 'test-key';
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
            getReader() {
                return {
                    async read() {
                        if (served >= chunks.length) {
                            return { done: true, value: undefined };
                        }
                        const value = chunks[served];
                        served += 1;
                        return { done: false, value };
                    }
                };
            }
        }
    });

    try {
        const handlers = {};
        const app = {
            get(path, handler) {
                handlers[`GET ${path}`] = handler;
            },
            post(path, handler) {
                handlers[`POST ${path}`] = handler;
            }
        };
        const { registerProxy } = await import('../src/proxy.js');
        const waitQueue = createWaitQueue({ tickMs: 1000 });
        const channelState = {
            stateOf: () => ({ activeAccountId: 'a1', inFlight: 0, switching: false, switchLockUntil: 0, lastServedAt: 0 }),
            tryAcquire: () => true,
            maxInFlightOf: () => 2,
            release: () => {},
            isSwitching: () => false,
            isChannelCooling: () => false,
            isSwitchLocked: () => false,
            accountBlockReason: () => null,
            isAccountUsable: () => true,
            isFeatureBlocked: () => false,
            isVisionBlocked: () => false,
            contextCapOf: () => null,
            nextCursor: () => 0,
            beginSwitch: () => true,
            completeSwitch: () => {},
            activate: () => {},
            refreshSwitchLock: () => false,
            lockSwitch: () => {},
            cooldownAccount: () => {},
            backoffChannel: () => {},
            noteRateLimit: () => ({ strikes: 0, escalated: false }),
            blockFeature: () => {},
            excludeModel: () => {},
            blockVision: () => {},
            capContext: () => {},
            accountCooldownRemaining: () => 0
        };
        const picked = {
            provider: 'p',
            accountId: 'a1',
            model: 'm',
            score: 0,
            tier: null,
            contextTokens: 100,
            outputTokens: 100,
            modelMaxOutputTokens: 0,
            outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
            switchInfo: null,
            trace: null
        };
        registerProxy({
            app,
            config: {
                routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0 },
                gateway: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'AGENT2API_API_KEY', apiKeyFile: 'x' }
            },
            registry: {
                getPools: () => [],
                state: { accounts: [] },
                hasAcctGroup: () => true,
                entryPricing: () => null,
                catalogPricing: () => ({ currency: 'cny', fxRate: null }),
                isModelEnabled: () => true,
                isAccountRoutable: () => true
            },
            scheduler: { select: () => picked },
            channelState,
            store: { record() {} },
            switchLog: { record() {} },
            waitQueue
        });

        // 假客户端：highWaterMark=1 → 第一次 write 就返回 false（永远背压）
        const raw = new Writable({
            highWaterMark: 1,
            write(chunk, enc, cb) {
                setTimeout(cb, 5);
            }
        });
        raw.writeHead = () => {};
        const writes = [];
        const origWrite = raw.write.bind(raw);
        raw.write = (chunk) => {
            writes.push(chunk);
            return origWrite(chunk);
        };

        const reply = {
            raw,
            hijack() {},
            code() {
                return reply;
            },
            header() {
                return reply;
            },
            send() {
                return reply;
            }
        };
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        await handlers['POST /v1/chat/completions'](request, reply);

        assert.equal(writes.length, 4, '四块数据都要写出去');
        assert.equal(served, 4, '上游四块都读完');
        waitQueue.stop();
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.AGENT2API_API_KEY;
    }
});

/**
 * 错误文案脱敏（2026-12-07）：
 * 上游错误体里夹带手机号时，请求流水 / 换号流水 / 回给客户端的文案要遮掉中间四位；
 * 12 位以上的数字串与已遮过的文案不动。
 */
test('手机号脱敏：11 位遮中间四位，长数字串与已遮文案不动', () => {
    assert.equal(maskPhoneInText('上游 403：联系 17512342125 处理'), '上游 403：联系 175****2125 处理');
    assert.equal(maskPhoneInText('12 位 175123421255 不是手机号'), '12 位 175123421255 不是手机号');
    assert.equal(maskPhoneInText('订单号 217512342125 不遮'), '订单号 217512342125 不遮');
    assert.equal(maskPhoneInText('已遮 175****2125 不重复处理'), '已遮 175****2125 不重复处理');
    // 文案里本来就有 **** 分隔线时不能整段跳过，真手机号照样要遮
    assert.equal(maskPhoneInText('分节 **** 联系 17512342125'), '分节 **** 联系 175****2125');
    assert.equal(maskPhoneInText(null), '');
    assert.equal(maskPhoneInText(undefined), '');
});

/**
 * 接入层出站（复合键改造）：
 * hub 的 resolveTarget 决定这次发到哪（地址 / 密钥 / 上游模型 / 附加头），
 * target 未就绪时与「单号组缺失」同款处置（短冷却该号、不发请求）。
 * 用假 fetch 接管全局 fetch，不连任何真实端口。
 */

/** 假 app：只收路由处理函数，不启动 Fastify */
function fakeApp() {
    const handlers = {};
    return {
        handlers,
        app: {
            get(path, handler) {
                handlers[`GET ${path}`] = handler;
            },
            post(path, handler) {
                handlers[`POST ${path}`] = handler;
            }
        }
    };
}

/** 假 channelState：记录冷却 / 换号锁 / 稳定锁续期调用，其余放行 */
function fakeChannelState() {
    const calls = { cooldown: [], lockSwitch: [], backoff: [], refreshLock: [] };
    return {
        calls,
        state: {
            stateOf: () => ({ activeAccountId: 'acc1', inFlight: 0, lastServedAt: 0, switching: false, switchLockUntil: 0 }),
            tryAcquire: () => true,
            maxInFlightOf: () => 2,
            release: () => {},
            isSwitching: () => false,
            isChannelCooling: () => false,
            isSwitchLocked: () => false,
            beginSwitch: () => true,
            completeSwitch: () => {},
            abortSwitch: () => {},
            activate: () => {},
            refreshSwitchLock: (provider) => {
                calls.refreshLock.push({ provider });
                return true;
            },
            cooldownAccount: (provider, accountId, seconds, reason) => {
                calls.cooldown.push({ provider, accountId, seconds, reason });
            },
            lockSwitch: (provider, seconds, reason) => {
                calls.lockSwitch.push({ provider, seconds, reason });
            },
            backoffChannel: (provider, seconds, reason) => {
                calls.backoff.push({ provider, seconds, reason });
            },
            noteRateLimit: () => ({ strikes: 0, escalated: false }),
            blockFeature: () => {},
            excludeModel: () => {},
            excludeAccountModel: () => {},
            blockVision: () => {},
            capContext: () => {},
            accountCooldownRemaining: () => 0
        }
    };
}

/** 假 reply：够非流式 / 失败应答走完 code / header / send */
async function fakeReply() {
    const { EventEmitter } = await import('node:events');
    const raw = new EventEmitter();
    raw.writableEnded = false;
    const reply = {
        raw,
        statusCode: null,
        body: null,
        hijack() {},
        code(status) {
            reply.statusCode = status;
            return reply;
        },
        header() {
            return reply;
        },
        send(body) {
            reply.body = body;
            return reply;
        }
    };
    return reply;
}

/** 选路结果：状态键用复合键 */
function pickedOf(provider) {
    return {
        provider,
        accountId: 'acc1',
        model: 'glm-5.3-flash',
        score: 0,
        tier: null,
        contextTokens: 100,
        outputTokens: 100,
        modelMaxOutputTokens: 0,
        outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
        switchInfo: null,
        trace: null
    };
}

/** 注册一个测试用 proxy：registry / channelState / accessHub / 选中的渠道都可注入 */
async function registerTestProxy({ accessHub = null, registry = {}, channelState = fakeChannelState(), records = [], syncCounter = { calls: 0 }, provider = 'zcode2api::zcode', scheduler = null, routing = {} } = {}) {
    const { registerProxy } = await import('../src/proxy.js');
    const { app, handlers } = fakeApp();
    registerProxy({
        app,
        config: {
            routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0, ...routing },
            gateway: { baseUrl: 'http://127.0.0.1:1' }
        },
        registry: {
            getPools: () => [],
            state: { accounts: [] },
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null }),
            isModelEnabled: () => true,
            isAccountRoutable: () => true,
            syncRoutingGroups: () => {
                syncCounter.calls += 1;
                return Promise.resolve();
            },
            ...registry
        },
        scheduler: scheduler ?? { select: () => pickedOf(provider) },
        channelState: channelState.state ?? channelState,
        store: { record: entry => records.push(entry) },
        switchLog: { record() {} },
        waitQueue: { depth: () => 0, notifyOne() {}, wait: async () => {} },
        accessHub
    });
    return { handlers, channelState, records };
}

test('接入层出站：URL / 密钥 / 上游模型 / 附加头都来自 hub 目标', async () => {
    const fetchCalls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        fetchCalls.push({ url, options });
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            async json() {
                return { id: 'x', usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } };
            },
            async text() {
                return '';
            }
        };
    };
    try {
        const records = [];
        const { handlers } = await registerTestProxy({
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'zcode2api',
                    channelId: 'zcode',
                    baseUrl: 'http://z2a.local:13001',
                    apiKey: 'z2a-secret-key',
                    outboundModel: 'glm-5.3-flash-upstream',
                    headers: { 'x-upstream-tag': 'z2a' }
                })
            },
            records
        });
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            reply
        );

        assert.equal(fetchCalls.length, 1, '应该只发一次');
        assert.equal(fetchCalls[0].url, 'http://z2a.local:13001/v1/chat/completions', '地址来自目标');
        assert.equal(fetchCalls[0].options.headers.Authorization, 'Bearer z2a-secret-key', '鉴权来自目标');
        assert.equal(fetchCalls[0].options.headers['x-upstream-tag'], 'z2a', '附加头要合并进请求');
        assert.equal(JSON.parse(fetchCalls[0].options.body).model, 'glm-5.3-flash-upstream', '上游模型 id 来自目标');
        assert.equal(reply.statusCode, 200);
        assert.equal(JSON.stringify(records).includes('z2a-secret-key'), false, '密钥不能进请求流水');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

/**
 * 发一次非流式请求并截取出站 fetch 的 headers / body（测试出站会话头规则专用）。
 * 每次独立替换 globalThis.fetch 并在 finally 恢复，不污染其它用例。
 */
async function captureOutboundRequest({ accessId, accountId, headers = {}, body = null, targetHeaders = {} }) {
    const fetchCalls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        fetchCalls.push({ url, options });
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            async json() {
                return { id: 'x', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
            },
            async text() {
                return '';
            }
        };
    };
    try {
        const channelId = 'test-ch';
        const provider = `${accessId}::${channelId}`;
        const { handlers } = await registerTestProxy({
            provider,
            scheduler: { select: () => ({ ...pickedOf(provider), accountId }) },
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId,
                    channelId,
                    baseUrl: 'http://a2a.local:18795',
                    apiKey: 'test-gateway-key',
                    outboundModel: 'acct-test',
                    headers: targetHeaders
                })
            }
        });
        let payload = { model: 'pool-model', messages: [], stream: false };
        if (body) {
            payload = body;
        }
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions']({ body: payload, headers }, reply);
        assert.equal(fetchCalls.length, 1, '成功转发只应打一次出站 fetch');
        return {
            headers: fetchCalls[0].options.headers,
            body: JSON.parse(fetchCalls[0].options.body),
            statusCode: reply.statusCode
        };
    } finally {
        globalThis.fetch = originalFetch;
    }
}

test('Agent2API 会话头出站：按目标账号加盐写 session-id / thread-id，身份头与原始会话值不外泄', async () => {
    const out = await captureOutboundRequest({
        accessId: 'agent2api',
        accountId: 'acc-a',
        headers: {
            'user-agent': 'ZCode/1.0',
            'x-session-id': '  sess-abc-123  ',
            'x-client-type': 'zcode',
            'x-title': 'zcode',
            'x-agent2api-client': 'zcode'
        }
    });
    const expected = createHash('sha256').update('acc-a\nsess-abc-123').digest('hex').slice(0, 32);
    assert.equal(out.statusCode, 200);
    assert.equal(out.headers['session-id'], expected, 'session-id 应是账号+去空白会话号的加盐摘要');
    assert.equal(out.headers['thread-id'], expected, 'thread-id 与 session-id 同值');
    assert.equal(out.headers['user-agent'], 'ZCode/1.0', 'UA 照常透传');
    assert.equal(out.headers['x-client-type'], undefined, '客户端身份头不透传');
    assert.equal(out.headers['x-title'], undefined, '客户端身份头不透传');
    assert.equal(out.headers['x-agent2api-client'], undefined, '客户端身份头不透传');
    assert.equal(JSON.stringify(out.headers).includes('sess-abc-123'), false, '原始会话号不能出现在出站头里');
});

test('Agent2API 会话头出站：同账号同会话恒定、换账号必不同', async () => {
    const requestHeaders = { 'x-session-id': 'sess-stable-1' };
    const first = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-a', headers: requestHeaders });
    const second = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-a', headers: requestHeaders });
    const switched = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-b', headers: requestHeaders });
    assert.equal(first.headers['session-id'], second.headers['session-id'], '同账号同对话多次请求摘要必须一致');
    assert.notEqual(first.headers['session-id'], switched.headers['session-id'], '换账号后摘要必须不同，杜绝跨号关联');
});

test('Agent2API 会话头出站：脏值 / 超长 / 非 ASCII 整条丢弃，备选头名与 body 缓存键保留', async () => {
    const invalidValues = ['bad\nheader', 'bad\rvalue', 'bad\0nul', '中文会话', 'with space', '   ', 'a'.repeat(257)];
    for (const value of invalidValues) {
        const out = await captureOutboundRequest({
            accessId: 'agent2api',
            accountId: 'acc-a',
            headers: { 'x-session-id': value }
        });
        assert.equal(out.headers['session-id'], undefined, `非法会话头应整条丢弃：${JSON.stringify(value)}`);
        assert.equal(out.headers['thread-id'], undefined, `非法会话头应整条丢弃 thread-id：${JSON.stringify(value)}`);
    }
    // 边界 256 字符放行
    const boundary = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-a', headers: { 'x-session-id': 'x'.repeat(256) } });
    assert.match(boundary.headers['session-id'], /^[0-9a-f]{32}$/);
    // 入站来源优先级：x-session-id > session-id > session_id
    const viaSessionId = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-a', headers: { 'session-id': 'sess-via-1' } });
    assert.equal(viaSessionId.headers['session-id'], createHash('sha256').update('acc-a\nsess-via-1').digest('hex').slice(0, 32));
    const viaSessionIdUnder = await captureOutboundRequest({ accessId: 'agent2api', accountId: 'acc-a', headers: { 'session_id': 'sess-via-2' } });
    assert.equal(viaSessionIdUnder.headers['session-id'], createHash('sha256').update('acc-a\nsess-via-2').digest('hex').slice(0, 32));
    // body 自带 prompt_cache_key 不改动，由网关自己优先采用
    const withBodyKey = await captureOutboundRequest({
        accessId: 'agent2api',
        accountId: 'acc-a',
        headers: { 'x-session-id': 'sess-abc' },
        body: { model: 'pool-model', messages: [], stream: false, prompt_cache_key: 'body-pck-keep' }
    });
    assert.equal(withBodyKey.body.prompt_cache_key, 'body-pck-keep', 'body 里的 prompt_cache_key 原样保留');
});

test('非 Agent2API 接入会话头出站：不透传客户端会话头，适配器附加头照常合并', async () => {
    const out = await captureOutboundRequest({
        accessId: 'workbuddy2api',
        accountId: 'uid-1',
        headers: { 'x-session-id': 'sess-no-forward', 'session-id': 'sess-no-forward-2', 'user-agent': 'TestUA/1.0' },
        targetHeaders: { 'X-Realm': 'cn' }
    });
    assert.equal(out.headers['session-id'], undefined, '非 Agent2API 接入不透传 session-id');
    assert.equal(out.headers['thread-id'], undefined, '非 Agent2API 接入不透传 thread-id');
    assert.equal(out.headers['X-Realm'], 'cn', '适配器附加头照常合并');
    assert.equal(out.headers['user-agent'], 'TestUA/1.0', 'UA 照常透传');
});

test('稳定锁续期：沿用现有活跃号（档 0）时每个请求都补一次锁', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
            return { id: 'x', usage: {} };
        },
        async text() {
            return '';
        }
    });
    try {
        const channelState = fakeChannelState();
        const { handlers } = await registerTestProxy({
            channelState,
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'zcode2api',
                    channelId: 'zcode',
                    baseUrl: 'http://z2a.local:13001',
                    apiKey: 'k',
                    outboundModel: 'glm-5.3-flash-upstream',
                    headers: {}
                })
            }
        });
        // pickedOf 的 score 固定为 0（活跃号直连）：每发一单都该续期一次
        for (let i = 0; i < 2; i += 1) {
            const reply = await fakeReply();
            await handlers['POST /v1/chat/completions'](
                { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
                reply
            );
        }
        assert.equal(channelState.calls.refreshLock.length, 2, '两次请求各补一次锁');
        assert.equal(channelState.calls.refreshLock[0].provider, 'zcode2api::zcode', '按复合键续期');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('请求流水带接入 id：复合键剥前缀，旧裸键留空', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
            return { id: 'x', usage: {} };
        },
        async text() {
            return '';
        }
    });
    try {
        const accessHub = {
            getPools: () => [],
            snapshot: () => ({ accounts: [] }),
            resolveTarget: () => ({
                ok: true,
                accessId: 'zcode2api',
                channelId: 'zcode',
                baseUrl: 'http://z2a.local:13001',
                apiKey: 'k',
                outboundModel: 'glm-5.3-flash-upstream',
                headers: {}
            })
        };
        const composite = [];
        const compositeProxy = await registerTestProxy({ accessHub, records: composite, provider: 'zcode2api::zcode' });
        await compositeProxy.handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            await fakeReply()
        );
        assert.equal(composite[0]?.accessId, 'zcode2api', '复合键要剥出接入 id');
        assert.equal(composite[0]?.provider, 'zcode2api::zcode', '渠道仍记复合键');

        const bare = [];
        const bareProxy = await registerTestProxy({ accessHub, records: bare, provider: 'racoon' });
        await bareProxy.handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            await fakeReply()
        );
        assert.equal(bare[0]?.accessId, '', '旧裸键不猜接入，留空给页面兜底');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('接入层出站：目标未就绪时不发请求、按复合键短冷却该号', async () => {
    let fetched = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        fetched += 1;
        throw new Error('目标未就绪时不该发请求');
    };
    try {
        const { FIXED_FAILURE_SEC } = await import('../../shared/failureDurations.js');
        const records = [];
        const channelState = fakeChannelState();
        const { handlers } = await registerTestProxy({
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({ ok: false, reason: '单号 key 未就绪' })
            },
            channelState,
            records
        });
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [] }, headers: {} },
            reply
        );

        assert.equal(fetched, 0, '解析不到目标时不该发请求');
        assert.equal(channelState.calls.cooldown.length, 1, '应该冷却该号');
        assert.equal(channelState.calls.cooldown[0].provider, 'zcode2api::zcode', '状态按复合键写');
        assert.equal(channelState.calls.cooldown[0].seconds, FIXED_FAILURE_SEC.noGroupCooldown);
        assert.equal(records[0]?.error, '单号 key 未就绪', '流水记目标未就绪的原因');
        assert.equal(reply.statusCode, 502, '本单最终按上游失败回');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('404 缺组特判只对 Agent2API：zcode2api 的 404 不重拉单号组', async () => {
    const bodyText = JSON.stringify({ error: { code: 'model_not_found', message: '模型不存在' } });
    const originalFetch = globalThis.fetch;
    const install404 = () => {
        globalThis.fetch = async () => ({
            ok: false,
            status: 404,
            headers: { get: () => 'application/json' },
            async text() {
                return bodyText;
            }
        });
    };
    try {
        const { FIXED_FAILURE_SEC } = await import('../../shared/failureDurations.js');

        // zcode2api：上游模型故意写成 acct- 形态，证明拦截来自接入判定而不是前缀
        const z2aState = fakeChannelState();
        const z2aSync = { calls: 0 };
        const z2a = await registerTestProxy({
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'zcode2api',
                    baseUrl: 'http://z2a.local',
                    apiKey: 'k',
                    outboundModel: 'acct-fake-group'
                })
            },
            channelState: z2aState,
            syncCounter: z2aSync
        });
        install404();
        await z2a.handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [] }, headers: {} },
            await fakeReply()
        );
        assert.equal(z2aSync.calls, 0, 'zcode2api 的 404 不该重拉 Agent2API 单号组');
        assert.equal(z2aState.calls.cooldown.length, 0, '也不该按缺组冷却（通用 404 透传）');

        // agent2api：同样的响应与 acct- 模型，走缺组处置
        const a2aState = fakeChannelState();
        const a2aSync = { calls: 0 };
        const a2a = await registerTestProxy({
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'agent2api',
                    baseUrl: 'http://a2a.local',
                    apiKey: 'k',
                    outboundModel: 'acct-fake-group'
                })
            },
            channelState: a2aState,
            syncCounter: a2aSync,
            provider: 'agent2api::racoon'
        });
        install404();
        await a2a.handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [] }, headers: {} },
            await fakeReply()
        );
        assert.equal(a2aSync.calls, 1, 'Agent2API 缺组要立刻重拉对账');
        assert.equal(a2aState.calls.cooldown.length, 1, 'Agent2API 缺组要冷却该号');
        assert.equal(a2aState.calls.cooldown[0].provider, 'agent2api::racoon');
        assert.equal(a2aState.calls.cooldown[0].seconds, FIXED_FAILURE_SEC.noGroupCooldown);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('错误文案脱敏：Bearer 短 token 与 api_key / x-api-key 字段值都要盖住', () => {
    const text = 'upstream echo: Authorization: Bearer zk2-old-secret, {"api_key":"sk-live-12345678","x-api-key":"abcd1234efgh"}';
    const masked = maskPhoneInText(text);
    assert.equal(masked.includes('zk2-old-secret'), false);
    assert.equal(masked.includes('sk-live-12345678'), false);
    assert.equal(masked.includes('abcd1234efgh'), false);
    assert.ok(masked.includes('Bearer ••••'));
});

/**
 * /v1/models 兜底（2026-12-08）：
 * publicModels 是 Agent2API 注册表从网关同步来的池条目；网关没起 / 还没同步完时它是空的。
 * 池里有别的接入的成员时（复合键非 agent2api），那些成员照样能接活 → 按下发成员目录兜底；
 * 池里全是 Agent2API 成员又没同步到 publicModels，说明网关本身没好，仍回空清单。
 */
test('/v1/models：池里有别的接入成员时按成员目录兜底下发', async () => {
    const { registerProxy } = await import('../src/proxy.js');
    const { app, handlers } = fakeApp();
    const accessHub = {
        getPools: () => [{
            id: 'zcode2api::zcode-pool',
            members: [{ provider: 'zcode2api::zcode', channelId: 'zcode', model: 'glm-5.3-flash' }]
        }],
        snapshot: () => ({
            accounts: [],
            modelCatalog: {
                providers: [{
                    id: 'zcode2api::zcode',
                    models: [{
                        id: 'glm-5.3-flash',
                        provider: 'zcode2api::zcode',
                        supportsImages: false,
                        supportsToolCall: true,
                        supportsReasoning: true
                    }]
                }]
            }
        })
    };
    registerProxy({
        app,
        config: { routing: {}, gateway: { baseUrl: 'http://127.0.0.1:1' } },
        registry: { getPools: () => [], state: { accounts: [], publicModels: [] } },
        scheduler: { select: () => null },
        channelState: { isVisionBlocked: () => false },
        store: { record() {} },
        switchLog: { record() {} },
        waitQueue: { depth: () => 0, notifyOne() {}, wait: async () => {} },
        accessHub
    });

    const payload = await handlers['GET /v1/models']();
    assert.equal(payload.data.length, 1, '别的接入有成员就要下发统一代理模型');
    assert.equal(payload.data[0].supports_tool_call, true, '工具位按成员目录（camelCase）算');
    assert.equal(payload.data[0].supports_reasoning, true, '推理位按成员目录（camelCase）算');
    assert.equal(payload.data[0].source_model, '', '没有池条目时不瞎报 source_model');

    // 池里全是 Agent2API 成员 + publicModels 空 = 网关还没同步完 → 仍回空清单（不误导客户端）
    const gatewayOnly = {
        getPools: () => [{
            id: 'agent2api::pool',
            members: [{ provider: 'agent2api::raccoon', channelId: 'raccoon', model: 'glm-5.3-flash' }]
        }],
        snapshot: () => ({
            accounts: [],
            modelCatalog: {
                providers: [{
                    id: 'agent2api::raccoon',
                    models: [{ id: 'glm-5.3-flash', provider: 'agent2api::raccoon', supportsToolCall: true }]
                }]
            }
        })
    };
    const emptyProxy = await registerTestProxy({ accessHub: gatewayOnly });
    const empty = await emptyProxy.handlers['GET /v1/models']();
    assert.deepEqual(empty, { object: 'list', data: [] }, '网关没同步完时不下发模型');
});

/**
 * 对外模型可配（2026-12-13）：
 * id / 显示名 / 广告规格从 routing 现读，页面「对外模型」保存即生效；
 * id / 名字留空按池成员自动拼（publicModelIdentity），规格空串回落出厂默认值；
 * 选路逻辑完全不看这几个键。
 */
test('/v1/models：对外模型 id 与广告规格按 routing 现读，留空按池成员自动拼', async () => {
    const { registerProxy } = await import('../src/proxy.js');
    const accessHub = {
        getPools: () => [{
            id: 'zcode2api::zcode-pool',
            members: [{ provider: 'zcode2api::zcode', channelId: 'zcode', model: 'glm-5.3-flash' }]
        }],
        snapshot: () => ({
            accounts: [],
            modelCatalog: {
                providers: [{
                    id: 'zcode2api::zcode',
                    models: [{ id: 'glm-5.3-flash', provider: 'zcode2api::zcode', supportsToolCall: true }]
                }]
            }
        })
    };
    const build = (routing) => {
        const { app, handlers } = fakeApp();
        registerProxy({
            app,
            config: { routing, gateway: { baseUrl: 'http://127.0.0.1:1' } },
            registry: { getPools: () => [], state: { accounts: [], publicModels: [] } },
            scheduler: { select: () => null },
            channelState: { isVisionBlocked: () => false },
            store: { record() {} },
            switchLog: { record() {} },
            waitQueue: { depth: () => 0, notifyOne() {}, wait: async () => {} },
            accessHub
        });
        return handlers['GET /v1/models'];
    };

    const custom = await build({
        publicModelId: 'my-router-model',
        publicModelName: '我的统一模型',
        publicModelMaxInputTokens: 512000,
        publicModelMaxOutputTokens: 128000
    })();
    assert.equal(custom.data[0].id, 'my-router-model');
    assert.equal(custom.data[0].name, '我的统一模型');
    assert.equal(custom.data[0].max_input_tokens, 512000);
    assert.equal(custom.data[0].max_output_tokens, 128000);

    // 空串 / 缺键：id 与显示名按池成员自动拼（唯一成员 glm-5.3-flash → A2A-glm5.3f-pool）
    const auto = await build({ publicModelId: '', publicModelName: '' })();
    assert.equal(auto.data[0].id, 'A2A-glm5.3f-pool');
    assert.equal(auto.data[0].name, 'GLM 5.3 Flash');
    assert.equal(auto.data[0].max_input_tokens, 500000);
    assert.equal(auto.data[0].max_output_tokens, 100000);

    // 旗舰开关打开：非 flash 家族也拼进 id（这里池里只有 flash 成员，结果与关着一致）
    const flagship = await build({ publicModelIncludeFlagship: true })();
    assert.equal(flagship.data[0].id, 'A2A-glm5.3f-pool');
});

/**
 * 零额度 / 限制器拦下的换号锁至少 1 小时（`02-16`）：
 * ① 网关 503 限制器拦截：不锁号、不退避渠道，但加 1 小时换号锁；
 * ② 选路因零额度 / 限制器命中换号：换到新号后补 1 小时换号锁，其它原因不加。
 */
test('网关 503 限制器拦下：不锁号不退避渠道，但换号锁至少 1 小时', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: false,
        status: 503,
        headers: { get: () => 'application/json' },
        async json() {
            return {};
        },
        async text() {
            return JSON.stringify({ error: { message: '所有启用中的账号都被限制器拦下' } });
        }
    });
    try {
        const channelState = fakeChannelState();
        const { handlers } = await registerTestProxy({
            provider: 'agent2api::zcode',
            channelState,
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'agent2api',
                    channelId: 'zcode',
                    baseUrl: 'http://limiter.local:13001',
                    apiKey: 'k',
                    outboundModel: 'glm-5.3-flash',
                    headers: {}
                })
            }
        });
        const reply = await fakeReply();
        await handlers['POST /v1/chat/completions'](
            { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
            reply
        );
        const hit = channelState.calls.lockSwitch.find(item => item.seconds === 3600);
        assert.ok(hit, `应给渠道加 3600 秒换号锁，实际 lockSwitch：${JSON.stringify(channelState.calls.lockSwitch)}`);
        assert.equal(channelState.calls.cooldown.length, 0, '限制器 503 不锁号');
        assert.equal(channelState.calls.backoff.length, 0, '限制器 503 不退避渠道');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('换号原因带 1 小时锁：零额度 / 限制器原因换号后补 1 小时，普通原因不补', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
            return { id: 'x', usage: {} };
        },
        async text() {
            return '';
        }
    });
    try {
        for (const reason of ['zeroBalance', 'limiterBlocked', 'limiterModelBlocked', 'localCooldown']) {
            const channelState = fakeChannelState();
            const picked = { ...pickedOf('agent2api::zcode'), score: 2 };
            picked.switchInfo = { fromAccount: 'acc0', toAccount: 'acc1', reason };
            const { handlers } = await registerTestProxy({
                provider: 'agent2api::zcode',
                channelState,
                scheduler: { select: () => picked },
                accessHub: {
                    getPools: () => [],
                    snapshot: () => ({ accounts: [] }),
                    resolveTarget: () => ({
                        ok: true,
                        accessId: 'agent2api',
                        channelId: 'zcode',
                        baseUrl: 'http://switch.local:13001',
                        apiKey: 'k',
                        outboundModel: 'glm-5.3-flash',
                        headers: {}
                    })
                }
            });
            const reply = await fakeReply();
            await handlers['POST /v1/chat/completions'](
                { body: { model: 'pool-model', messages: [], stream: false }, headers: {} },
                reply
            );
            const special = channelState.calls.lockSwitch.filter(item => item.seconds === 3600);
            if (reason === 'localCooldown') {
                assert.equal(special.length, 0, '普通冷却换号不加 1 小时特殊锁');
            } else {
                assert.equal(special.length, 1, `${reason} 换号应补一把 3600 秒换号锁`);
            }
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

/**
 * 推理参数去重（2026-12-30）：
 * 客户端同时发 reasoning_effort 与 reasoning.effort 时，按渠道白名单删掉 reasoning.effort、
 * 保留顶层档位；不在白名单的渠道原样透传。
 */
test('推理参数去重：同时存在两套档位时删 reasoning.effort，保留 summary 与顶层档位', () => {
    const input = { reasoning_effort: 'max', reasoning: { effort: 'max', summary: 'auto' }, temperature: 0.2 };
    const result = normalizeDuplicateReasoning(input);
    assert.equal(result.reasoning_effort, 'max');
    assert.deepEqual(result.reasoning, { summary: 'auto' });
    assert.equal(result.temperature, 0.2);
    assert.deepEqual(input.reasoning, { effort: 'max', summary: 'auto' }, '不修改原对象');

    const emptyAfter = normalizeDuplicateReasoning({ reasoningEffort: 'high', reasoning: { effort: 'high' } });
    assert.equal(emptyAfter.reasoningEffort, 'high');
    assert.equal(Object.prototype.hasOwnProperty.call(emptyAfter, 'reasoning'), false, 'reasoning 变空后删掉整个对象');
});

test('推理参数去重：只出现一套（或没有）时原样返回同一对象', () => {
    const onlyTop = { reasoning_effort: 'max', messages: [] };
    assert.equal(normalizeDuplicateReasoning(onlyTop), onlyTop);
    const onlyObject = { reasoning: { effort: 'max', summary: 'auto' } };
    assert.equal(normalizeDuplicateReasoning(onlyObject), onlyObject);
    const nullEffort = { reasoning_effort: 'max', reasoning: { effort: null } };
    assert.equal(normalizeDuplicateReasoning(nullEffort), nullEffort);
    assert.equal(normalizeDuplicateReasoning(null), null);
    assert.equal(normalizeDuplicateReasoning('x'), 'x');
});

test('推理参数去重：转发时只对白名单命中渠道生效', async () => {
    const originalFetch = globalThis.fetch;
    const bodies = [];
    globalThis.fetch = async (url, options) => {
        bodies.push(JSON.parse(options.body));
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            async json() {
                return { id: 'x', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
            },
            async text() {
                return '';
            }
        };
    };
    try {
        async function sendWith(provider) {
            const { handlers } = await registerTestProxy({
                provider,
                routing: { reasoningDedupeProviders: ['amd-token-factory'] },
                accessHub: {
                    getPools: () => [],
                    snapshot: () => ({ accounts: [] }),
                    resolveTarget: () => ({
                        ok: true,
                        accessId: 'agent2api',
                        channelId: 'amd-token-factory',
                        baseUrl: 'http://gw.local:18795',
                        apiKey: 'gw-key',
                        outboundModel: 'DeepSeek-V4.1-Flash',
                        headers: {}
                    })
                }
            });
            const reply = await fakeReply();
            await handlers['POST /v1/chat/completions'](
                {
                    body: {
                        model: 'acct-x',
                        messages: [{ role: 'user', content: 'hi' }],
                        stream: false,
                        reasoning_effort: 'max',
                        reasoning: { effort: 'max', summary: 'auto' }
                    },
                    headers: {}
                },
                reply
            );
        }
        await sendWith('agent2api::amd-token-factory');
        assert.equal(bodies[0].reasoning_effort, 'max');
        assert.deepEqual(bodies[0].reasoning, { summary: 'auto' });
        await sendWith('agent2api::other-provider');
        assert.equal(bodies[1].reasoning_effort, 'max');
        assert.deepEqual(bodies[1].reasoning, { effort: 'max', summary: 'auto' }, '白名单外渠道原样透传');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

/**
 * 流内错误帧命中渠道规则（03-13）：
 * AMD Token Factory 模型容量满在流已开始输出后到达 —— 按帧内文案走渠道规则，只排除该「渠道 × 模型」
 * 条目（不锁号、不退避渠道、不加失败换号锁），并释放会话绑定，下一单重新选路。
 */
test('流内错误帧命中渠道规则：排除该条目并释放会话绑定，不按连接层退避', async () => {
    const { Writable } = await import('node:stream');
    const chunks = [
        new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'),
        new TextEncoder().encode('data: {"error":{"message":"AMD Token Factory 上游返回 429: AMD Token Factory 上游返回 429: Model \'DeepSeek-V4.1-Flash\' is at capacity; you can also use another model. Please retry in 5 seconds. [model_concurrency_rate_limit_exceeded]"}}\n\n'),
        new TextEncoder().encode('data: [DONE]\n\n')
    ];
    let served = 0;
    const originalFetch = globalThis.fetch;
    process.env.AGENT2API_API_KEY = 'test-key';
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
            getReader() {
                return {
                    async read() {
                        if (served >= chunks.length) {
                            return { done: true, value: undefined };
                        }
                        const value = chunks[served];
                        served += 1;
                        return { done: false, value };
                    }
                };
            }
        }
    });
    const waitQueue = createWaitQueue({ tickMs: 1000 });
    try {
        const handlers = {};
        const app = {
            get(path, handler) {
                handlers[`GET ${path}`] = handler;
            },
            post(path, handler) {
                handlers[`POST ${path}`] = handler;
            }
        };
        const { registerProxy } = await import('../src/proxy.js');
        const records = [];
        const excluded = [];
        const released = [];
        const bound = [];
        const backoffs = [];
        const switchLocks = [];
        const channelState = {
            stateOf: () => ({ activeAccountId: 'a1', inFlight: 0, switching: false, switchLockUntil: 0, lastServedAt: 0 }),
            tryAcquire: () => true,
            maxInFlightOf: () => 2,
            release: () => {},
            isSwitching: () => false,
            isChannelCooling: () => false,
            isSwitchLocked: () => false,
            accountBlockReason: () => null,
            isAccountUsable: () => true,
            isFeatureBlocked: () => false,
            isVisionBlocked: () => false,
            contextCapOf: () => null,
            nextCursor: () => 0,
            beginSwitch: () => true,
            completeSwitch: () => {},
            activate: () => {},
            refreshSwitchLock: () => false,
            lockSwitch: (...args) => {
                switchLocks.push(args);
            },
            cooldownAccount: () => {},
            backoffChannel: (...args) => {
                backoffs.push(args);
            },
            noteRateLimit: () => ({ strikes: 0, escalated: false }),
            blockFeature: () => {},
            excludeModel: (...args) => {
                excluded.push(args);
            },
            excludeAccountModel: () => {},
            blockVision: () => {},
            capContext: () => {},
            accountCooldownRemaining: () => 0
        };
        const picked = {
            provider: 'agent2api::amd-token-factory',
            accountId: 'a1',
            model: 'DeepSeek-V4.1-Flash',
            score: 0,
            tier: null,
            contextTokens: 100,
            outputTokens: 100,
            modelMaxOutputTokens: 0,
            outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
            switchInfo: null,
            trace: null
        };
        const sessionBinding = {
            lookup: () => null,
            bind: (...args) => {
                bound.push(args);
                return true;
            },
            release: (id) => {
                released.push(id);
                return true;
            },
            heldOf: () => 0,
            snapshot: () => []
        };
        registerProxy({
            app,
            config: {
                routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0 },
                gateway: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'AGENT2API_API_KEY', apiKeyFile: 'x' }
            },
            registry: {
                getPools: () => [],
                state: { accounts: [] },
                hasAcctGroup: () => true,
                entryPricing: () => null,
                catalogPricing: () => ({ currency: 'cny', fxRate: null }),
                isModelEnabled: () => true,
                isAccountRoutable: () => true
            },
            scheduler: { select: () => picked },
            channelState,
            store: { record: entry => records.push(entry) },
            switchLog: { record() {} },
            waitQueue,
            sessionBinding
        });
        const raw = new Writable({
            write(chunk, enc, cb) {
                cb();
            }
        });
        raw.writeHead = () => {};
        const reply = {
            raw,
            hijack() {},
            code() {
                return reply;
            },
            header() {
                return reply;
            },
            send() {
                return reply;
            }
        };
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: { 'x-session-id': 'sess-amd-1' } };
        await handlers['POST /v1/chat/completions'](request, reply);

        assert.equal(bound.length, 1, '占到并发位后绑会话');
        assert.equal(released.includes('sess-amd-1'), true, '流内错误帧收口要释放会话绑定，下一单重新选路');
        assert.equal(excluded.length, 1, '命中渠道规则：排除该条目一次');
        assert.equal(excluded[0][0], 'agent2api::amd-token-factory');
        assert.equal(excluded[0][1], 'DeepSeek-V4.1-Flash');
        assert.equal(excluded[0][2], FIXED_FAILURE_SEC.amdModelCapacityExclude, '排除时长走时长真源');
        assert.equal(backoffs.length, 0, '命中渠道规则不再按连接层退避渠道');
        assert.equal(switchLocks.length, 0, '不锁号、不加失败换号锁');
        assert.equal(records.length, 1);
        assert.equal(records[0].failKind, 'modelCapacity');
        assert.equal(records[0].ok, false);
        assert.equal(records[0].status, 0);
        assert.ok(String(records[0].error).includes('at capacity'));
    } finally {
        waitQueue.stop();
        globalThis.fetch = originalFetch;
        delete process.env.AGENT2API_API_KEY;
    }
});

/**
 * 流内错误帧后客户端立刻断开（Loomy 长流超时实测形态）：
 * 上游先输出大量内容，流内错误帧转发给客户端后客户端立即断开连接。
 * 这次失败仍必须按上游错误帧处置：Loomy 502 超时规则 → 整条渠道退避（不锁号）、
 * 释放会话绑定，流水记「流中断」而不是「客户端断开」。
 */
test('流内错误帧后客户端立刻断开：仍按上游失败退避渠道并释放会话绑定', async () => {
    const { Writable } = await import('node:stream');
    const chunks = [
        new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n'),
        new TextEncoder().encode('data: {"error":{"code":"loomy_upstream","message":"上游返回 502: 响应超时，请重试","type":"upstream_error"}}\n\n')
    ];
    let served = 0;
    let raw = null;
    const originalFetch = globalThis.fetch;
    process.env.AGENT2API_API_KEY = 'test-key';
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
            getReader() {
                return {
                    async read() {
                        if (served >= chunks.length) {
                            // 模拟客户端收到错误帧后立刻断开：close 先到，随后上游读取以 abort 失败
                            raw.emit('close');
                            throw new Error('This operation was aborted');
                        }
                        const value = chunks[served];
                        served += 1;
                        return { done: false, value };
                    }
                };
            }
        }
    });
    const waitQueue = createWaitQueue({ tickMs: 1000 });
    try {
        const handlers = {};
        const app = {
            get(path, handler) {
                handlers[`GET ${path}`] = handler;
            },
            post(path, handler) {
                handlers[`POST ${path}`] = handler;
            }
        };
        const { registerProxy } = await import('../src/proxy.js');
        const records = [];
        const backoffs = [];
        const switchLocks = [];
        const cooldowns = [];
        const excluded = [];
        const released = [];
        const bound = [];
        const channelState = {
            stateOf: () => ({ activeAccountId: 'a1', inFlight: 0, switching: false, switchLockUntil: 0, lastServedAt: 0 }),
            tryAcquire: () => true,
            maxInFlightOf: () => 2,
            release: () => {},
            isSwitching: () => false,
            isChannelCooling: () => false,
            isSwitchLocked: () => false,
            accountBlockReason: () => null,
            isAccountUsable: () => true,
            isFeatureBlocked: () => false,
            isVisionBlocked: () => false,
            contextCapOf: () => null,
            nextCursor: () => 0,
            beginSwitch: () => true,
            completeSwitch: () => {},
            activate: () => {},
            refreshSwitchLock: () => false,
            lockSwitch: (...args) => {
                switchLocks.push(args);
            },
            cooldownAccount: (...args) => {
                cooldowns.push(args);
            },
            backoffChannel: (...args) => {
                backoffs.push(args);
            },
            noteRateLimit: () => ({ strikes: 0, escalated: false }),
            blockFeature: () => {},
            excludeModel: (...args) => {
                excluded.push(args);
            },
            excludeAccountModel: () => {},
            blockVision: () => {},
            capContext: () => {},
            accountCooldownRemaining: () => 0
        };
        const picked = {
            provider: 'agent2api::loomy',
            accountId: 'a1',
            model: 'GLM-5.3-Flash',
            score: 0,
            tier: null,
            contextTokens: 100,
            outputTokens: 100,
            modelMaxOutputTokens: 0,
            outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
            switchInfo: null,
            trace: null
        };
        const sessionBinding = {
            lookup: () => null,
            bind: (...args) => {
                bound.push(args);
                return true;
            },
            release: (id) => {
                released.push(id);
                return true;
            },
            heldOf: () => 0,
            snapshot: () => []
        };
        registerProxy({
            app,
            config: {
                routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0 },
                gateway: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'AGENT2API_API_KEY', apiKeyFile: 'x' }
            },
            registry: {
                getPools: () => [],
                state: { accounts: [] },
                hasAcctGroup: () => true,
                entryPricing: () => null,
                catalogPricing: () => ({ currency: 'cny', fxRate: null }),
                isModelEnabled: () => true,
                isAccountRoutable: () => true
            },
            scheduler: { select: () => picked },
            channelState,
            store: { record: entry => records.push(entry) },
            switchLog: { record() {} },
            waitQueue,
            sessionBinding
        });
        raw = new Writable({
            write(chunk, enc, cb) {
                cb();
            }
        });
        raw.writeHead = () => {};
        const reply = {
            raw,
            hijack() {},
            code() {
                return reply;
            },
            header() {
                return reply;
            },
            send() {
                return reply;
            }
        };
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: { 'x-session-id': 'sess-loomy-1' } };
        await handlers['POST /v1/chat/completions'](request, reply);

        assert.equal(bound.length, 1, '占到并发位后绑会话');
        assert.equal(released.includes('sess-loomy-1'), true, '客户端收到错误帧后断开也要释放会话绑定');
        assert.equal(backoffs.length, 1, 'Loomy 502 超时命中渠道规则：退避整条渠道');
        assert.equal(backoffs[0][0], 'agent2api::loomy');
        assert.equal(backoffs[0][1], FIXED_FAILURE_SEC.loomyTimeoutBackoff, '退避时长走时长真源');
        assert.equal(cooldowns.length, 0, '不锁号');
        assert.equal(excluded.length, 0, '不排除条目');
        assert.equal(switchLocks.length, 1, '渠道级失败仍加失败换号锁');
        assert.equal(records.length, 1);
        assert.equal(records[0].failKind, 'timeout');
        assert.equal(records[0].ok, false);
        assert.equal(records[0].status, 0);
        assert.ok(String(records[0].error).includes('流中断：上游返回 502: 响应超时'));
        assert.equal(records[0].error === '客户端断开', false, '不能把上游错误帧后的断开误记成客户端断开');
    } finally {
        waitQueue.stop();
        globalThis.fetch = originalFetch;
        delete process.env.AGENT2API_API_KEY;
    }
});

/**
 * 流空闲超时测试夹具：fetch 返回受控 SSE reader，测试按时间点推 chunk 或结束流；
 * close 负责停等待队列、恢复 fetch 与环境变量。
 */
async function createIdleStreamHarness() {
    const { Writable } = await import('node:stream');
    const { registerProxy } = await import('../src/proxy.js');
    const encoder = new TextEncoder();
    const originalFetch = globalThis.fetch;
    process.env.AGENT2API_API_KEY = 'test-key';
    let signal = null;
    const queued = [];
    const pendingReads = [];
    const rejectPending = () => {
        const list = pendingReads.splice(0);
        for (const item of list) {
            item.reject(new Error('This operation was aborted'));
        }
    };
    const resolveChunk = (chunk) => {
        const waiter = pendingReads.shift();
        if (waiter) {
            waiter.resolve(chunk);
            return;
        }
        queued.push(chunk);
    };
    globalThis.fetch = async (url, options) => {
        signal = options.signal;
        if (signal) {
            signal.addEventListener('abort', rejectPending, { once: true });
        }
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'text/event-stream' },
            body: {
                getReader() {
                    return {
                        read() {
                            if (queued.length > 0) {
                                return Promise.resolve(queued.shift());
                            }
                            if (signal && signal.aborted) {
                                return Promise.reject(new Error('This operation was aborted'));
                            }
                            return new Promise((resolve, reject) => {
                                pendingReads.push({ resolve, reject });
                            });
                        }
                    };
                }
            }
        };
    };
    const handlers = {};
    const app = {
        get(path, handler) {
            handlers[`GET ${path}`] = handler;
        },
        post(path, handler) {
            handlers[`POST ${path}`] = handler;
        }
    };
    const records = [];
    const written = [];
    const waitQueue = createWaitQueue({ tickMs: 1000 });
    const channelState = {
        stateOf: () => ({ activeAccountId: 'a1', inFlight: 0, switching: false, switchLockUntil: 0, lastServedAt: 0 }),
        tryAcquire: () => true,
        maxInFlightOf: () => 2,
        release: () => {},
        isSwitching: () => false,
        isChannelCooling: () => false,
        isSwitchLocked: () => false,
        accountBlockReason: () => null,
        isAccountUsable: () => true,
        isFeatureBlocked: () => false,
        isVisionBlocked: () => false,
        contextCapOf: () => null,
        nextCursor: () => 0,
        beginSwitch: () => true,
        completeSwitch: () => {},
        activate: () => {},
        refreshSwitchLock: () => false,
        lockSwitch: () => {},
        cooldownAccount: () => {},
        backoffChannel: () => {},
        noteRateLimit: () => ({ strikes: 0, escalated: false }),
        blockFeature: () => {},
        excludeModel: () => {},
        excludeAccountModel: () => {},
        blockVision: () => {},
        capContext: () => {},
        accountCooldownRemaining: () => 0
    };
    const picked = {
        provider: 'agent2api::loomy',
        accountId: 'a1',
        model: 'GLM-5.3-Flash',
        score: 0,
        tier: null,
        contextTokens: 100,
        outputTokens: 100,
        modelMaxOutputTokens: 0,
        outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
        switchInfo: null,
        trace: null
    };
    const sessionBinding = {
        lookup: () => null,
        bind: () => true,
        release: () => true,
        heldOf: () => 0,
        snapshot: () => []
    };
    registerProxy({
        app,
        config: {
            routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0 },
            gateway: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'AGENT2API_API_KEY', apiKeyFile: 'x' }
        },
        registry: {
            getPools: () => [],
            state: { accounts: [] },
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null }),
            isModelEnabled: () => true,
            isAccountRoutable: () => true
        },
        scheduler: { select: () => picked },
        channelState,
        store: { record: entry => records.push(entry) },
        switchLog: { record() {} },
        waitQueue,
        sessionBinding
    });
    const raw = new Writable({
        write(chunk, enc, cb) {
            written.push(Buffer.from(chunk).toString('utf8'));
            cb();
        }
    });
    raw.writeHead = () => {};
    const reply = {
        raw,
        hijack() {},
        code() {
            return reply;
        },
        header() {
            return reply;
        },
        send() {
            return reply;
        }
    };
    return {
        handlers,
        reply,
        records,
        written,
        pushText(text) {
            resolveChunk({ done: false, value: encoder.encode(text) });
        },
        endStream() {
            resolveChunk({ done: true, value: undefined });
        },
        async flush() {
            await new Promise(resolve => setImmediate(resolve));
            await new Promise(resolve => setImmediate(resolve));
        },
        close() {
            waitQueue.stop();
            globalThis.fetch = originalFetch;
            delete process.env.AGENT2API_API_KEY;
        }
    };
}

/**
 * 流帧进度判定（03-14）：只有内容 / 推理 / 工具调用 / 错误帧才算真实进度；
 * 空 delta、role 首帧、finish_reason、usage 末帧与 [DONE] 都不重置空闲计时。
 */
test('流帧进度判定：只认内容 / 推理 / 工具 / 错误，空块与保活不算', () => {
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"role":"assistant"}}]}')), false, 'role 首帧不算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{}}]}')), false, '空 delta 不算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"content":""}}]}')), false, '空正文不算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{},"finish_reason":"stop"}]}')), false, 'finish_reason 不算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"usage":{"prompt_tokens":1,"completion_tokens":2}}')), false, 'usage-only 不算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"content":"你好"}}]}')), true, '正文算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"reasoning_content":"思考中"}}]}')), true, '推理内容算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"reasoning":"思考中"}}]}')), true, 'reasoning 算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"choices":[{"delta":{"tool_calls":[{"id":"call_1"}]}}]}')), true, '工具调用算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"error":{"message":"上游返回 502: 响应超时"}}')), true, '错误帧算进度');
    assert.equal(streamFrameHasProgress(JSON.parse('{"error":null}')), false, 'error:null 不算进度');
    assert.equal(streamFrameHasProgress(null), false, '空帧不算进度');
});

/**
 * 流空闲超时（03-14）：保活 / 空块 / role / usage 帧都不能给半开连接续命；
 * 120 秒内没有真实内容帧就 abort 上游，按流中断收口，不重试也不罚渠道。
 */
test('流空闲计时：空块 / 保活帧不续命，120 秒没有真实内容帧即中断', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = await createIdleStreamHarness();
    try {
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        const running = harness.handlers['POST /v1/chat/completions'](request, harness.reply);
        harness.pushText('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        await harness.flush();
        t.mock.timers.tick(110 * 1000);
        harness.pushText(': keep-alive\n\n');
        harness.pushText('data: {"choices":[{"delta":{}}],"usage":null}\n\n');
        harness.pushText('data: {"usage":{"prompt_tokens":1,"completion_tokens":0}}\n\n');
        await harness.flush();
        t.mock.timers.tick(11 * 1000);
        await harness.flush();
        harness.endStream();
        await running;
        assert.equal(harness.records.length, 1, '超时后应记一次流水');
        assert.equal(harness.records[0].status, 0);
        assert.equal(harness.records[0].ok, false);
        assert.equal(harness.records[0].failKind, null);
        assert.ok(String(harness.records[0].error).includes('流空闲超过 120 秒'), '超过 120 秒无真实内容帧应判定空闲超时');
        assert.ok(harness.written.join('').includes('stream_interrupted'), '中断时给客户端补 SSE 错误事件');
    } finally {
        harness.close();
        t.mock.timers.reset();
    }
});

/**
 * 流空闲超时（03-14）：真实内容帧会重置计时；总时长超过 120 秒但每段都有内容时继续流。
 */
test('流空闲计时：真实内容帧重置计时，跨过原截止时间仍继续', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = await createIdleStreamHarness();
    try {
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        const running = harness.handlers['POST /v1/chat/completions'](request, harness.reply);
        harness.pushText('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        await harness.flush();
        t.mock.timers.tick(110 * 1000);
        harness.pushText('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
        await harness.flush();
        t.mock.timers.tick(30 * 1000);
        await harness.flush();
        assert.equal(harness.records.length, 0, '内容帧已重置计时，总 140 秒不应触发 120 秒空闲中断');
        harness.pushText('data: [DONE]\n\n');
        await harness.flush();
        harness.endStream();
        await running;
        assert.equal(harness.records.length, 1);
        assert.equal(harness.records[0].status, 200);
        assert.equal(harness.records[0].ok, true);
        assert.equal(harness.records[0].error, null);
    } finally {
        harness.close();
        t.mock.timers.reset();
    }
});

/**
 * 首块预检测试夹具：按尝试顺序给每轮 fetch 配独立的 SSE 流；
 * 选路按尝试顺序切换渠道（picks 用完复用最后一个）；流读完后可保持挂起，
 * 用来验证慢首字超时。close 负责停等待队列、恢复 fetch 与环境变量。
 */
async function createFirstChunkHarness({ streams, picks, routing = {} }) {
    const { Writable } = await import('node:stream');
    const { registerProxy } = await import('../src/proxy.js');
    const encoder = new TextEncoder();
    const originalFetch = globalThis.fetch;
    process.env.AGENT2API_API_KEY = 'test-key';
    let fetchCount = 0;
    globalThis.fetch = async (url, options) => {
        const spec = streams[fetchCount] ?? { chunks: [], keepOpen: false };
        fetchCount += 1;
        let index = 0;
        const signal = options?.signal ?? null;
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'text/event-stream' },
            body: {
                getReader() {
                    return {
                        read() {
                            if (index < spec.chunks.length) {
                                const value = encoder.encode(spec.chunks[index]);
                                index += 1;
                                return Promise.resolve({ done: false, value });
                            }
                            if (spec.keepOpen !== true) {
                                return Promise.resolve({ done: true, value: undefined });
                            }
                            if (signal && signal.aborted) {
                                return Promise.reject(new Error('This operation was aborted'));
                            }
                            return new Promise((resolve, reject) => {
                                if (signal) {
                                    signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
                                }
                            });
                        }
                    };
                }
            }
        };
    };
    const handlers = {};
    const app = {
        get(path, handler) {
            handlers[`GET ${path}`] = handler;
        },
        post(path, handler) {
            handlers[`POST ${path}`] = handler;
        }
    };
    const records = [];
    const written = [];
    const backoffs = [];
    const cooldowns = [];
    let selectCount = 0;
    const makePicked = (item) => ({
        provider: item.provider,
        accountId: item.accountId,
        model: item.model,
        score: 0,
        tier: null,
        contextTokens: 100,
        outputTokens: 100,
        modelMaxOutputTokens: 0,
        outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
        switchInfo: null,
        trace: null
    });
    const channelState = {
        stateOf: () => ({ activeAccountId: 'a1', inFlight: 0, switching: false, switchLockUntil: 0, lastServedAt: 0 }),
        tryAcquire: () => true,
        maxInFlightOf: () => 2,
        release: () => {},
        isSwitching: () => false,
        isChannelCooling: () => false,
        isSwitchLocked: () => false,
        accountBlockReason: () => null,
        isAccountUsable: () => true,
        isFeatureBlocked: () => false,
        isVisionBlocked: () => false,
        contextCapOf: () => null,
        nextCursor: () => 0,
        beginSwitch: () => true,
        completeSwitch: () => {},
        activate: () => {},
        refreshSwitchLock: () => false,
        lockSwitch: () => {},
        cooldownAccount: (...args) => {
            cooldowns.push(args);
        },
        backoffChannel: (...args) => {
            backoffs.push(args);
        },
        noteRateLimit: () => ({ strikes: 0, escalated: false }),
        blockFeature: () => {},
        excludeModel: () => {},
        excludeAccountModel: () => {},
        blockVision: () => {},
        capContext: () => {},
        accountCooldownRemaining: () => 0
    };
    const sessionBinding = {
        lookup: () => null,
        bind: () => true,
        release: () => true,
        heldOf: () => 0,
        snapshot: () => []
    };
    const waitQueue = createWaitQueue({ tickMs: 1000 });
    registerProxy({
        app,
        config: {
            routing: { proxyAttempts: picks.length, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0, ...routing },
            gateway: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'AGENT2API_API_KEY', apiKeyFile: 'x' }
        },
        registry: {
            getPools: () => [],
            state: { accounts: [] },
            hasAcctGroup: () => true,
            entryPricing: () => null,
            catalogPricing: () => ({ currency: 'cny', fxRate: null }),
            isModelEnabled: () => true,
            isAccountRoutable: () => true
        },
        scheduler: {
            select: () => {
                const index = Math.min(selectCount, picks.length - 1);
                selectCount += 1;
                return makePicked(picks[index]);
            }
        },
        channelState,
        store: { record: entry => records.push(entry) },
        switchLog: { record() {} },
        waitQueue,
        sessionBinding
    });
    const raw = new Writable({
        write(chunk, enc, cb) {
            written.push(Buffer.from(chunk).toString('utf8'));
            cb();
        }
    });
    raw.writeHead = () => {};
    const reply = {
        raw,
        statusCode: null,
        body: null,
        hijack() {},
        code(status) {
            reply.statusCode = status;
            return reply;
        },
        header() {
            return reply;
        },
        send(body) {
            reply.body = body;
            return reply;
        }
    };
    return {
        handlers,
        reply,
        records,
        written,
        backoffs,
        cooldowns,
        fetchCount: () => fetchCount,
        async flush() {
            await new Promise(resolve => setImmediate(resolve));
            await new Promise(resolve => setImmediate(resolve));
        },
        close() {
            waitQueue.stop();
            globalThis.fetch = originalFetch;
            delete process.env.AGENT2API_API_KEY;
        }
    };
}

/**
 * 首块预检（03-13）：纯 SSE 注释行块（网关心跳保活 `: keepalive`）不算首块；
 * 至少有一个非空行且全部以 `:` 开头才算，混有 data / event 等真实字段行不算。
 */
test('SSE 注释行块判定：只有纯注释行块算保活', () => {
    assert.equal(isCommentOnlySseChunk(': keepalive\n\n'), true, '单行心跳是纯注释块');
    assert.equal(isCommentOnlySseChunk(': keep-alive\n: ping\n\n'), true, '多行注释块');
    assert.equal(isCommentOnlySseChunk(''), false, '空文本不算');
    assert.equal(isCommentOnlySseChunk('  \n\n'), false, '纯空白不算');
    assert.equal(isCommentOnlySseChunk('data: {"choices":[]}\n\n'), false, 'data 行是真实数据');
    assert.equal(isCommentOnlySseChunk('event: message\n\n'), false, 'event 行是真实字段');
    assert.equal(isCommentOnlySseChunk(': keepalive\n\ndata: {"choices":[]}\n\n'), false, '注释混真实字段按真实块处理');
});

/**
 * 首块预检（03-13）：心跳注释行不算首块；心跳后的首个真实帧若是错误帧且未命中渠道规则，
 * 回落连接层失败（退避该渠道、不锁号），本单换渠道重试。
 */
test('首块预检：心跳注释行跳过，首帧错误帧未命中规则回落连接层并换渠道重试', async () => {
    const firstProvider = 'agent2api::custom-ea99d68e1da3';
    const secondProvider = 'agent2api::loomy';
    const harness = await createFirstChunkHarness({
        streams: [
            {
                chunks: [
                    ': keepalive\n\n',
                    'data: {"error":{"type":"upstream_error","message":"上游请求失败（直连）: error sending request for url (https://opencode.ai/zen/go/v1/chat/completions) → client error (SendRequest) → connection error → 远程主机强迫关闭了一个现有的连接。 (os error 10054)"}}\n\n'
                ],
                keepOpen: false
            },
            {
                chunks: [
                    'data: {"choices":[{"delta":{"content":"第二渠道回答"}}]}\n\n',
                    'data: [DONE]\n\n'
                ],
                keepOpen: false
            }
        ],
        picks: [
            { provider: firstProvider, accountId: 'a1', model: 'deepseek-v4.1-flash' },
            { provider: secondProvider, accountId: 'a2', model: 'GLM-5.3-Flash' }
        ],
        routing: { channelBackoffSec: 10 }
    });
    try {
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        await harness.handlers['POST /v1/chat/completions'](request, harness.reply);
        assert.equal(harness.fetchCount(), 2, '首帧错误帧换渠道重试一次');
        assert.equal(harness.backoffs.length, 1, '第一条渠道按连接层失败退避');
        assert.equal(harness.backoffs[0][0], firstProvider);
        assert.equal(harness.backoffs[0][1], 10);
        assert.equal(harness.cooldowns.length, 0, '连接层失败不锁号');
        assert.equal(harness.records.length, 2, '两次尝试各记一条流水');
        assert.equal(harness.records[0].attempt, 0);
        assert.equal(harness.records[0].status, 0);
        assert.equal(harness.records[0].failKind, 'network');
        assert.ok(String(harness.records[0].error).includes('上游流首帧错误'));
        assert.ok(String(harness.records[0].error).includes('os error 10054'));
        assert.equal(harness.records[1].attempt, 1);
        assert.equal(harness.records[1].provider, secondProvider);
        assert.equal(harness.records[1].status, 200);
        assert.equal(harness.records[1].ok, true);
        const body = harness.written.join('');
        assert.ok(body.includes('第二渠道回答'), '客户端收到第二渠道正文');
        assert.equal(body.includes(': keepalive'), false, '心跳注释行不转给客户端');
    } finally {
        harness.close();
    }
});

/**
 * 首块预检（03-13）：只收到心跳注释行不清慢首字定时器；
 * 真实数据超过 slowFirstByteSec 未到仍按 timeout 处置（退避渠道 + 冷却账号）并换渠道重试。
 */
test('首块预检：只有心跳注释行不解除慢首字定时，超时仍按 timeout 换渠道', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const firstProvider = 'agent2api::custom-ea99d68e1da3';
    const secondProvider = 'agent2api::loomy';
    const harness = await createFirstChunkHarness({
        streams: [
            { chunks: [': keepalive\n\n'], keepOpen: true },
            {
                chunks: [
                    ': keepalive\n\n',
                    'data: {"choices":[{"delta":{"content":"重试成功"}}]}\n\n',
                    'data: [DONE]\n\n'
                ],
                keepOpen: false
            }
        ],
        picks: [
            { provider: firstProvider, accountId: 'a1', model: 'deepseek-v4.1-flash' },
            { provider: secondProvider, accountId: 'a2', model: 'GLM-5.3-Flash' }
        ],
        routing: { slowFirstByteSec: 1, slowChannelBackoffSec: 120, slowAccountCooldownSec: 600 }
    });
    try {
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        const running = harness.handlers['POST /v1/chat/completions'](request, harness.reply);
        await harness.flush();
        t.mock.timers.tick(1000);
        await harness.flush();
        await running;
        assert.equal(harness.records.length, 2, '超时后换渠道重试一次');
        assert.equal(harness.records[0].status, 0);
        assert.equal(harness.records[0].failKind, 'timeout');
        assert.equal(harness.cooldowns.length, 1, '慢首字超时按决策冷却该号');
        assert.equal(harness.cooldowns[0][0], firstProvider);
        assert.ok(harness.cooldowns[0][2] > 0, '冷却时长来自 timeout 决策（带抖动）');
        assert.equal(harness.backoffs.length, 1, '慢首字超时退避该渠道');
        assert.equal(harness.backoffs[0][0], firstProvider);
        assert.equal(harness.backoffs[0][1], 120);
        assert.equal(harness.records[1].provider, secondProvider);
        assert.equal(harness.records[1].status, 200);
        assert.equal(harness.records[1].ok, true);
        const body = harness.written.join('');
        assert.ok(body.includes('重试成功'), '第二渠道正文透传给客户端');
        assert.equal(body.includes(': keepalive'), false, '心跳注释行不转给客户端');
    } finally {
        harness.close();
        t.mock.timers.reset();
    }
});

/**
 * 首块预检（03-13）：心跳注释行后收到真实正文帧时照常开流透传，流记成功。
 */
test('首块预检：心跳后的真实内容帧照常透传并记成功流水', async () => {
    const harness = await createFirstChunkHarness({
        streams: [
            {
                chunks: [
                    ': keepalive\n\n',
                    ': keepalive\n\n',
                    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
                    'data: [DONE]\n\n'
                ],
                keepOpen: false
            }
        ],
        picks: [{ provider: 'agent2api::loomy', accountId: 'a1', model: 'GLM-5.3-Flash' }]
    });
    try {
        const request = { body: { model: 'pool', messages: [], stream: true }, headers: {} };
        await harness.handlers['POST /v1/chat/completions'](request, harness.reply);
        assert.equal(harness.records.length, 1);
        assert.equal(harness.records[0].status, 200);
        assert.equal(harness.records[0].ok, true);
        assert.equal(harness.records[0].error, null);
        const body = harness.written.join('');
        assert.ok(body.includes('你好'), '心跳后的正文照常透传');
        assert.equal(body.includes(': keepalive'), false, '心跳注释行不占首块也不转给客户端');
    } finally {
        harness.close();
    }
});
