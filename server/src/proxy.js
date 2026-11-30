import { readGatewayKey } from './config.js';
import { externalModelId } from './groupReconciler.js';

/**
 * 对外统一代理模型 id(2026-11-30 定):客户端只认这一个名字。
 * 选路不看它(调度器按上下文/输出档位选渠道与号),所以池子/成员怎么变,这个名字都不用改。
 */
const PUBLIC_MODEL_ID = 'Agent2API-dp4.1flash+glm5.3flash+m3.1flash-pool';

/** 对外统一模型固定上报的规格：1M 上下文 / 300K 输出（2026-11-30 定）。选路仍按成员能力与档位，不看这两个数。 */
const PUBLIC_MAX_INPUT_TOKENS = 1000000;
const PUBLIC_MAX_OUTPUT_TOKENS = 300000;

/**
 * 对外 OpenAI 兼容接口（阶段 2）：
 * - GET  /v1/models：固定下发一个统一代理模型（客户端不感知池与成员）；
 * - POST /v1/chat/completions：调度选路 → 转发到 acct-* 单号组 → SSE 不缓冲直通。
 *
 * 失败处理：429/额度 → 账号软冷却；401/403 → 账号长冷却；5xx/网络 → 渠道短退避；
 * 同渠道失败不换号，失败后换渠道重试（次数上限 proxyAttempts），全失败回 502。
 */
export function registerProxy({ app, config, registry, scheduler, channelState, store }) {
    const routing = config.routing ?? {};

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function noChannelError(poolModel) {
        return {
            error: {
                message: `没有可用渠道承接 ${poolModel}（并发 / 冷却 / 换号约束）`,
                type: 'router_no_channel',
                code: 'no_channel'
            }
        };
    }

    function upstreamError(poolModel, error) {
        return {
            error: {
                message: `上游转发失败：${error ?? '未知'}`,
                type: 'upstream_error',
                code: 'upstream_error'
            }
        };
    }

    /**
     * 对外模型清单:只下发一个统一代理模型(2026-11-30 起)。
     * 规格取所有池条目的最大值,能力位取交集 —— 与调度器「先按档位筛成员」同一口径。
     * source_model 只给面板按网关原组补成员清单用,不参与选路。
     */
    app.get('/v1/models', async () => {
        const list = (Array.isArray(registry.state.publicModels) ? registry.state.publicModels : [])
            .filter(entry => entry && entry.id);
        if (list.length === 0) {
            return { object: 'list', data: [] };
        }
        const every = (key) => list.every(entry => entry?.[key] === true);
        const images = every('supports_images');
        const baseName = String(list[0].name || '').replace(/^1M/, '').trim();
        return {
            object: 'list',
            data: [{
                object: 'model',
                id: PUBLIC_MODEL_ID,
                name: baseName || PUBLIC_MODEL_ID,
                created: 0,
                kind: 'chat',
                owned_by: 'routing-group',
                routing_group: true,
                is_default: true,
                source_model: String(list[0].id || ''),
                max_input_tokens: PUBLIC_MAX_INPUT_TOKENS,
                max_output_tokens: PUBLIC_MAX_OUTPUT_TOKENS,
                supports_images: images,
                supports_reasoning: every('supports_reasoning'),
                supports_tool_call: every('supports_tool_call'),
                supports_video: every('supports_video'),
                input_modalities: ['text', ...(images ? ['image'] : [])]
            }]
        };
    });

    app.post('/v1/chat/completions', async (request, reply) => {
        const body = request.body ?? {};
        const poolModel = String(body?.model ?? '');
        const deadline = Date.now() + Number(routing.queueTimeoutSec ?? 45) * 1000;
        const maxAttempts = Math.max(1, Number(routing.proxyAttempts ?? 3));
        let attempt = 0;
        let lastError = null;

        while (true) {
            const picked = scheduler.select({
                pools: registry.getPools(),
                accounts: registry.state.accounts,
                body
            });
            if (!picked) {
                if (String(routing.overflowPolicy ?? 'queue') !== 'queue' || Date.now() >= deadline) {
                    return reply.code(429).send(noChannelError(poolModel));
                }
                await sleep(500);
                continue;
            }
            if (!channelState.tryAcquire(picked.provider, Number(routing.maxInFlightPerChannel ?? 2))) {
                continue;
            }
            try {
                if (picked.score === 1) {
                    channelState.activate(picked.provider, picked.accountId);
                } else if (picked.score === 2) {
                    if (!channelState.beginSwitch(picked.provider)) {
                        continue;
                    }
                    channelState.completeSwitch(picked.provider, picked.accountId);
                }
                const outcome = await forwardOnce({ body, picked, request, reply, attempt });
                if (outcome.handled) {
                    return;
                }
                lastError = outcome.error;
            } finally {
                channelState.release(picked.provider);
            }
            attempt += 1;
            if (attempt >= maxAttempts) {
                break;
            }
        }
        return reply.code(502).send(upstreamError(poolModel, lastError));
    });

    /**
     * 透传给网关的请求头：只带调用方的 User-Agent（来源列才能显示真实客户端）。
     * 其余身份头（x-title / x-client-type / x-agent2api-client 等）一律不透传——
     * 会与网关按账号配的客户端身份混在一起串到上游，触发风控。
     * 只透传不补默认：调用方没发 UA 就不加；头值带控制字符（\r\n\0）会令
     * fetch 抛错，直接丢弃。
     */
    function forwardHeaders(request) {
        const headers = {};
        const userAgent = request.headers['user-agent'];
        if (typeof userAgent === 'string' && userAgent.trim() && !/[\r\n\0]/.test(userAgent)) {
            headers['user-agent'] = userAgent.trim();
        }
        return headers;
    }

    /**
     * 转发一次。handled=true 表示响应已经写回（成功 / 客户端断开 / 重试耗尽由外层兜底）；
     * handled=false 表示这次尝试失败，外层换渠道重试。
     */
    async function forwardOnce({ body, picked, request, reply, attempt }) {
        const started = Date.now();
        const poolModel = String(body?.model ?? '');
        const external = externalModelId(picked.provider, picked.model, picked.accountId);
        if (!external) {
            // 组还没对账出来：短冷却该号，换渠道试
            channelState.cooldownAccount(picked.provider, picked.accountId, 60);
            store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: '单号组缺失' }));
            return { handled: false, error: '单号组缺失（还没对账）' };
        }
        const payload = { ...body, model: external };
        const slowFirstByteMs = Math.max(0, Number(routing.slowFirstByteSec ?? 60)) * 1000;
        const slowChannelBackoffSec = Number(routing.slowChannelBackoffSec ?? 120);
        const slowAccountCooldownSec = Number(routing.slowAccountCooldownSec ?? 300);
        const controller = new AbortController();
        let slowHit = false;
        let slowTimer = null;
        /**
         * 慢检测定时器：从发出请求开始计时，首块数据（流式）或完整响应（非流式）到达前超时就中断。
         * 中断后由外层判断 slowHit，锁渠道 + 锁号并换渠道重试。
         */
        function armSlowTimer() {
            if (slowFirstByteMs <= 0) {
                return;
            }
            slowTimer = setTimeout(() => {
                slowHit = true;
                controller.abort();
            }, slowFirstByteMs);
        }
        function clearSlowTimer() {
            if (slowTimer) {
                clearTimeout(slowTimer);
                slowTimer = null;
            }
        }
        let clientGone = false;
        const onClose = () => {
            // reply.raw 的 close = 连接关闭或响应写完；用 writableEnded 区分「客户端提前断开」
            clientGone = !reply.raw.writableEnded;
            controller.abort();
        };
        reply.raw.on('close', onClose);

        let response;
        armSlowTimer();
        try {
            response = await fetch(`${config.gateway.baseUrl}/v1/chat/completions`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${readGatewayKey(config)}`,
                    'Content-Type': 'application/json',
                    ...forwardHeaders(request)
                },
                body: JSON.stringify(payload),
                signal: controller.signal
            });
        } catch (error) {
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (clientGone) {
                store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: '客户端断开' }));
                return { handled: true };
            }
            if (slowHit) {
                channelState.backoffChannel(picked.provider, slowChannelBackoffSec);
                channelState.cooldownAccount(picked.provider, picked.accountId, slowAccountCooldownSec);
                const reason = `上游响应超时（超过 ${slowFirstByteMs / 1000} 秒）`;
                store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: reason }));
                return { handled: false, error: reason };
            }
            channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
            store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: `上游连不上：${error.message}` }));
            return { handled: false, error: `上游连不上：${error.message}` };
        }

        if (!response.ok) {
            clearSlowTimer();
            reply.raw.off('close', onClose);
            const text = await response.text().catch(() => '');
            const status = response.status;
            if (status === 429) {
                channelState.cooldownAccount(picked.provider, picked.accountId, Number(routing.accountCooldownSec ?? 300));
            } else if (status === 401 || status === 403) {
                channelState.cooldownAccount(picked.provider, picked.accountId, Number(routing.accountHardBlockSec ?? 1800));
            } else if (status >= 500) {
                channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
            } else {
                // 400 等：可能是组缺失 / 参数问题，短冷却换渠道试
                channelState.cooldownAccount(picked.provider, picked.accountId, 60);
            }
            store.record(attemptRecord({ started, body, picked, attempt, status, error: text.slice(0, 160) }));
            return { handled: false, error: `上游 ${status}：${text.slice(0, 160)}`, status };
        }

        const contentType = response.headers.get('content-type') ?? '';
        const isStream = payload.stream === true || contentType.includes('text/event-stream');

        if (!isStream) {
            let json = null;
            try {
                json = await response.json();
            } catch (error) {
                clearSlowTimer();
                reply.raw.off('close', onClose);
                if (clientGone) {
                    store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: '客户端断开' }));
                    return { handled: true };
                }
                if (slowHit) {
                    channelState.backoffChannel(picked.provider, slowChannelBackoffSec);
                    channelState.cooldownAccount(picked.provider, picked.accountId, slowAccountCooldownSec);
                    const reason = `上游响应超时（超过 ${slowFirstByteMs / 1000} 秒）`;
                    store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: reason }));
                    return { handled: false, error: reason };
                }
                channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
                store.record(attemptRecord({ started, body, picked, attempt, status: response.status, error: '上游返回非 JSON' }));
                return { handled: false, error: '上游返回非 JSON' };
            }
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (!json) {
                channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
                store.record(attemptRecord({ started, body, picked, attempt, status: response.status, error: '上游返回非 JSON' }));
                return { handled: false, error: '上游返回非 JSON' };
            }
            const usage = json.usage ?? null;
            store.record(attemptRecord({
                started, body, picked, attempt,
                status: response.status,
                promptTokens: usage?.prompt_tokens ?? null,
                completionTokens: usage?.completion_tokens ?? null,
                totalTokens: usage?.total_tokens ?? null,
                stream: false
            }));
            reply.code(response.status).header('content-type', contentType || 'application/json').send(json);
            return { handled: true };
        }

        // SSE：先等第一块数据再 hijack / 写响应头——首字超时还来得及换渠道；
        // 收到首块后开始直通，之后的慢不再中断（客户端已经收到数据）。
        const reader = response.body.getReader();
        let firstChunk = null;
        try {
            firstChunk = await reader.read();
        } catch (error) {
            clearSlowTimer();
            reply.raw.off('close', onClose);
            if (clientGone) {
                store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: '客户端断开' }));
                return { handled: true };
            }
            if (slowHit) {
                channelState.backoffChannel(picked.provider, slowChannelBackoffSec);
                channelState.cooldownAccount(picked.provider, picked.accountId, slowAccountCooldownSec);
                const reason = `上游首字超时（超过 ${slowFirstByteMs / 1000} 秒）`;
                store.record(attemptRecord({ started, body, picked, attempt, status: 0, error: reason }));
                return { handled: false, error: reason };
            }
            channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
            store.record(attemptRecord({ started, body, picked, attempt, status: response.status, error: `上游流读取失败：${error.message}` }));
            return { handled: false, error: `上游流读取失败：${error.message}` };
        }
        clearSlowTimer();
        if (!firstChunk || firstChunk.done) {
            reply.raw.off('close', onClose);
            channelState.backoffChannel(picked.provider, Number(routing.channelBackoffSec ?? 10));
            store.record(attemptRecord({ started, body, picked, attempt, status: response.status, error: '上游流为空' }));
            return { handled: false, error: '上游流为空' };
        }
        reply.hijack();
        const raw = reply.raw;
        raw.writeHead(response.status, {
            'content-type': contentType || 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive'
        });
        const startedAt = started;
        let firstAt = null;
        let usage = null;
        let tail = '';
        let streamError = null;
        const decoder = new TextDecoder();
        let chunk = firstChunk;
        try {
            while (true) {
                if (!chunk) {
                    chunk = await reader.read();
                }
                const { done, value } = chunk;
                chunk = null;
                if (done) {
                    break;
                }
                if (!firstAt) {
                    firstAt = Date.now();
                }
                raw.write(Buffer.from(value));
                tail += decoder.decode(value, { stream: true });
                const lines = tail.split('\n');
                tail = lines.pop() ?? '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) {
                        continue;
                    }
                    const dataPart = trimmed.slice(5).trim();
                    if (!dataPart || dataPart === '[DONE]') {
                        continue;
                    }
                    if (dataPart.includes('"usage"') && dataPart.includes('total_tokens')) {
                        try {
                            const parsed = JSON.parse(dataPart);
                            if (parsed.usage) {
                                usage = parsed.usage;
                            }
                        } catch {
                            // 半行 JSON 忽略，等下一块
                        }
                    }
                }
            }
            raw.end();
        } catch (error) {
            streamError = error;
            try {
                raw.end();
            } catch {
                // 客户端已断开
            }
        } finally {
            reply.raw.off('close', onClose);
        }
        store.record(attemptRecord({
            started: startedAt, body, picked, attempt,
            status: response.status,
            firstResponseMs: firstAt ? firstAt - startedAt : null,
            promptTokens: usage?.prompt_tokens ?? null,
            completionTokens: usage?.completion_tokens ?? null,
            totalTokens: usage?.total_tokens ?? null,
            stream: true,
            error: clientGone ? '客户端断开' : (streamError ? `流中断：${streamError.message}` : null)
        }));
        return { handled: true };
    }

    function attemptRecord({ started, body, picked, attempt, status, error = null, ...rest }) {
        return {
            poolModel: String(body?.model ?? ''),
            provider: picked.provider,
            account: picked.accountId,
            upstreamModel: picked.model,
            tier: picked.tier?.id ?? null,
            score: picked.score,
            status,
            durationMs: Date.now() - started,
            error,
            attempt,
            ...rest
        };
    }
}