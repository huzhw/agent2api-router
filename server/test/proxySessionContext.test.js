import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerProxy } from '../src/proxy.js';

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

/** 假 channelState：只满足选路 / 占位 / 续锁调用，其余放行 */
function fakeChannelState() {
    return {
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
        refreshSwitchLock: () => true,
        cooldownAccount: () => {},
        lockSwitch: () => {},
        backoffChannel: () => {},
        noteRateLimit: () => ({ strikes: 0, escalated: false }),
        blockFeature: () => {},
        excludeModel: () => {},
        excludeAccountModel: () => {},
        blockVision: () => {},
        capContext: () => {},
        accountCooldownRemaining: () => 0,
        familyKeyOf: (provider) => provider
    };
}

/** 假 reply：够非流式应答走完 code / header / send */
function fakeReply() {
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

test('会话上下文样本：成功响应记实际 usage，下一轮同会话选路带 contextSample；无 usage 不覆盖旧样本', async () => {
    const originalFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = async () => {
        callCount += 1;
        if (callCount === 2) {
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                async json() {
                    return { id: 'x' };
                },
                async text() {
                    return '';
                }
            };
        }
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            async json() {
                return { id: 'x', usage: { prompt_tokens: 1200, completion_tokens: 1, total_tokens: 1201 } };
            },
            async text() {
                return '';
            }
        };
    };
    try {
        const samples = [];
        const scheduler = {
            select(options = {}) {
                if (options.channelTier && options.channelTier !== 'normal') {
                    return null;
                }
                samples.push(options.contextSample ?? null);
                return {
                    provider: 'agent2api::zcode-plugin',
                    accountId: 'acc1',
                    model: 'glm-5.3-flash',
                    score: 0,
                    tier: null,
                    contextTokens: 900,
                    contextEstimate: 1500,
                    outputTokens: 100,
                    modelMaxOutputTokens: 0,
                    outputPlan: { source: 'declared', declared: 100, estimate: null, cap: null },
                    switchInfo: null,
                    trace: null
                };
            }
        };
        const { app, handlers } = fakeApp();
        registerProxy({
            app,
            config: {
                routing: { proxyAttempts: 1, queueTimeoutSec: 1, queueMaxDepthPerChannel: 5, overflowPolicy: 'reject', slowFirstByteSec: 0 },
                gateway: { baseUrl: 'http://127.0.0.1:1' }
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
            scheduler,
            channelState: fakeChannelState(),
            store: { record() {} },
            switchLog: { record() {} },
            waitQueue: { depth: () => 0, notifyOne() {}, wait: async () => {} },
            accessHub: {
                getPools: () => [],
                snapshot: () => ({ accounts: [] }),
                resolveTarget: () => ({
                    ok: true,
                    accessId: 'agent2api',
                    channelId: 'zcode-plugin',
                    baseUrl: 'http://a2a.local:18000',
                    apiKey: 'k',
                    outboundModel: 'acct-test',
                    headers: {}
                })
            }
        });

        const request = {
            body: { model: 'pool-model', messages: [], stream: false },
            headers: { 'x-session-id': 'sess-ctx-1' }
        };
        const reply1 = fakeReply();
        await handlers['POST /v1/chat/completions'](request, reply1);
        const reply2 = fakeReply();
        await handlers['POST /v1/chat/completions'](request, reply2);
        const reply3 = fakeReply();
        await handlers['POST /v1/chat/completions'](request, reply3);

        assert.equal(samples.length, 3, '三单都走了正常选路');
        assert.equal(samples[0], null, '首单还没有实际用量样本');
        assert.deepEqual(
            samples[1],
            { promptTokens: 1200, completionTokens: 1, totalTokens: 1201, estimate: 1500 },
            '第二单带上一单返回的 prompt / completion / total 与当时字符粗估'
        );
        assert.deepEqual(samples[2], samples[1], '第二单响应没带 usage，不覆盖上一单样本');
    } finally {
        globalThis.fetch = originalFetch;
    }
});
