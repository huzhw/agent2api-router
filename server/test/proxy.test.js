import test from 'node:test';
import assert from 'node:assert/strict';
import { isMissingGroupResponse, publicModelCapabilities } from '../src/proxy.js';
import { createWaitQueue } from '../src/waitQueue.js';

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
