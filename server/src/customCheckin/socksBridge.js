/**
 * 本地免密 HTTP CONNECT 中转桥 → 上游带账号密码的 SOCKS5 代理（05-19）。
 *
 * 背景：Chromium / Edge 内核不支持「带用户名密码认证的 SOCKS5 代理」，直接把带账密的 socks5 传给
 * Playwright 会报 Browser does not support socks5 proxy authentication。
 *
 * 做法：每次给单个账号起浏览器时，在本机回环地址 127.0.0.1 的随机端口起一个临时免密 HTTP CONNECT 服务；
 * 浏览器只连这个本机端口，桥在后台用 Node net 完成上游 SOCKS5（RFC1928 + RFC1929）认证与 CONNECT
 * （ATYP=0x03 域名交上游远端解析，防 DNS 泄露），打通后双向透传加密 TCP 流。
 * 对上游平台而言出口 IP 与网关跑对话时完全一致；桥只监听 127.0.0.1，外部网络不可达。
 * 全程仅使用 Node 内置 http / net 模块。
 */
import http from 'node:http';
import net from 'node:net';
import { URL } from 'node:url';

/**
 * 上游连接与握手的单步超时（毫秒）。
 */
const HANDSHAKE_TIMEOUT_MS = 15000;

/**
 * 把任意值转成整端口号（显式 if/else，非法时回落传入的默认值）。
 * @param {unknown} raw 原始端口值
 * @param {number} fallback 默认值
 * @returns {number}
 */
function toPortNumber(raw, fallback) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && n <= 65535) {
        return Math.floor(n);
    }
    return fallback;
}

/**
 * 可精确按字节读取流的读取器（处理 TCP 分包与粘包）。
 */
class StreamReader {
    /**
     * @param {net.Socket} socket 已连接 socket
     */
    constructor(socket) {
        this.socket = socket;
        this.buf = Buffer.alloc(0);
        this.waiters = [];
        this.ended = false;
        this.onData = (chunk) => {
            this.buf = Buffer.concat([this.buf, chunk]);
            this.flush();
        };
        this.onEnd = () => {
            this.ended = true;
            this.flush();
        };
        socket.on('data', this.onData);
        socket.on('end', this.onEnd);
        socket.on('close', this.onEnd);
        socket.on('error', this.onEnd);
    }

    /**
     * 唤醒已满足字节数的读取请求。
     */
    flush() {
        const remaining = [];
        for (const w of this.waiters) {
            if (this.buf.length >= w.n) {
                const out = this.buf.subarray(0, w.n);
                this.buf = this.buf.subarray(w.n);
                clearTimeout(w.timer);
                w.resolve(out);
            } else if (this.ended) {
                clearTimeout(w.timer);
                w.reject(new Error('上游 SOCKS5 连接在握手阶段提前关闭'));
            } else {
                remaining.push(w);
            }
        }
        this.waiters = remaining;
    }

    /**
     * 读取恰好 n 字节。
     * @param {number} n 字节数
     * @param {number} timeoutMs 超时毫秒
     * @returns {Promise<Buffer>}
     */
    readExact(n, timeoutMs) {
        return new Promise((resolve, reject) => {
            const w = { n, resolve, reject, timer: null };
            w.timer = setTimeout(() => {
                reject(new Error('上游 SOCKS5 握手读取超时'));
            }, timeoutMs);
            this.waiters.push(w);
            this.flush();
        });
    }

    /**
     * 握手完成后摘除自身监听，交还底层 socket 给 pipe。
     */
    detach() {
        this.socket.removeListener('data', this.onData);
        this.socket.removeListener('end', this.onEnd);
        this.socket.removeListener('close', this.onEnd);
        this.socket.removeListener('error', this.onEnd);
        const leftover = this.buf;
        this.buf = Buffer.alloc(0);
        for (const w of this.waiters) {
            clearTimeout(w.timer);
            w.reject(new Error('SOCKS5 读取器已释放'));
        }
        this.waiters = [];
        return leftover;
    }
}

/**
 * 通过上游 SOCKS5 建立到目标 host:port 的隧道 socket。
 * @param {object} upstream 上游参数 { host, port, username, password }
 * @param {string} targetHost 目标域名或 IP
 * @param {number} targetPort 目标端口
 * @returns {Promise<net.Socket>}
 */
async function connectViaSocks5(upstream, targetHost, targetPort) {
    const sock = net.createConnection({ host: upstream.host, port: upstream.port });
    sock.setNoDelay(true);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error('连接上游 SOCKS5 服务器超时'));
        }, HANDSHAKE_TIMEOUT_MS);
        sock.once('connect', () => {
            clearTimeout(timer);
            resolve();
        });
        sock.once('error', (err) => {
            clearTimeout(timer);
            reject(new Error('连接上游 SOCKS5 失败：' + err.message));
        });
    });

    const reader = new StreamReader(sock);
    try {
        // 方法协商：声明支持无认证（0x00）与用户名密码（0x02）
        sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
        const methodResp = await reader.readExact(2, HANDSHAKE_TIMEOUT_MS);
        if (methodResp[0] !== 0x05) {
            throw new Error('上游返回非 SOCKS5 协议响应');
        }
        const chosen = methodResp[1];
        if (chosen === 0xff) {
            throw new Error('上游 SOCKS5 不接受我们的认证方式');
        }

        if (chosen === 0x02) {
            const uBuf = Buffer.from(String(upstream.username), 'utf8');
            const pBuf = Buffer.from(String(upstream.password), 'utf8');
            if (uBuf.length > 255 || pBuf.length > 255 || uBuf.length === 0) {
                throw new Error('SOCKS5 用户名或密码长度不合法');
            }
            const authPkt = Buffer.concat([
                Buffer.from([0x01, uBuf.length]),
                uBuf,
                Buffer.from([pBuf.length]),
                pBuf
            ]);
            sock.write(authPkt);
            const authResp = await reader.readExact(2, HANDSHAKE_TIMEOUT_MS);
            if (authResp[1] !== 0x00) {
                throw new Error('上游 SOCKS5 用户名密码认证被拒绝');
            }
        }

        // CONNECT 目标：ATYP=0x03 域名交上游解析，避免本机 DNS 泄露家庭网络信息
        const hostBytes = Buffer.from(targetHost, 'utf8');
        if (hostBytes.length > 255) {
            throw new Error('目标域名过长');
        }
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        const connectPkt = Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]),
            hostBytes,
            portBuf
        ]);
        sock.write(connectPkt);

        const head = await reader.readExact(4, HANDSHAKE_TIMEOUT_MS);
        if (head[0] !== 0x05) {
            throw new Error('上游 CONNECT 响应版本异常');
        }
        if (head[1] !== 0x00) {
            throw new Error('上游 SOCKS5 连接目标被拒绝（REP=' + head[1] + '）');
        }
        const atyp = head[3];
        if (atyp === 0x01) {
            await reader.readExact(6, 5000);
        } else if (atyp === 0x04) {
            await reader.readExact(18, 5000);
        } else if (atyp === 0x03) {
            const lenBuf = await reader.readExact(1, 5000);
            await reader.readExact(lenBuf[0] + 2, 5000);
        }

        reader.detach();
        return sock;
    } catch (err) {
        reader.detach();
        sock.destroy();
        throw err;
    }
}

/**
 * 启动一个本地免密 HTTP CONNECT 中转桥实例（生命周期跟随对应浏览器会话）。
 *
 * @param {object} proxyConfig 形如 { server: 'socks5://host:port', username, password }
 * @returns {Promise<{ serverUrl: string, close: () => Promise<void> }>}
 */
export async function startSocksBridge(proxyConfig) {
    const u = new URL(String(proxyConfig.server));
    let password = '';
    if (proxyConfig.password) {
        password = String(proxyConfig.password);
    }
    let username = '';
    if (proxyConfig.username) {
        username = String(proxyConfig.username);
    }
    const upstream = {
        host: u.hostname,
        port: toPortNumber(u.port, 1080),
        username,
        password
    };

    const openSockets = new Set();
    const server = http.createServer((req, res) => {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('CONNECT only');
    });

    server.on('connect', (req, clientSocket, head) => {
        openSockets.add(clientSocket);
        clientSocket.on('close', () => openSockets.delete(clientSocket));
        clientSocket.on('error', () => {});

        let raw = '';
        if (req.url) {
            raw = String(req.url);
        }
        let targetHost = '';
        let targetPort = 443;
        if (raw.startsWith('[')) {
            const closeIdx = raw.indexOf(']');
            if (closeIdx > 0) {
                targetHost = raw.slice(1, closeIdx);
                if (raw[closeIdx + 1] === ':') {
                    targetPort = toPortNumber(raw.slice(closeIdx + 2), 443);
                }
            }
        } else {
            const lastColon = raw.lastIndexOf(':');
            if (lastColon > 0) {
                targetHost = raw.slice(0, lastColon);
                targetPort = toPortNumber(raw.slice(lastColon + 1), 443);
            } else {
                targetHost = raw;
            }
        }

        if (!targetHost) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }

        connectViaSocks5(upstream, targetHost, targetPort).then((remoteSocket) => {
            openSockets.add(remoteSocket);
            remoteSocket.on('close', () => openSockets.delete(remoteSocket));
            remoteSocket.on('error', () => clientSocket.destroy());
            clientSocket.on('error', () => remoteSocket.destroy());

            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length > 0) {
                remoteSocket.write(head);
            }
            clientSocket.pipe(remoteSocket);
            remoteSocket.pipe(clientSocket);
        }).catch(() => {
            try {
                clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            } catch {
                clientSocket.destroy();
            }
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });

    const addr = server.address();
    const serverUrl = 'http://127.0.0.1:' + addr.port;

    return {
        serverUrl,
        close: async () => {
            for (const s of openSockets) {
                try {
                    s.destroy();
                } catch {
                    // 忽略关闭异常
                }
            }
            openSockets.clear();
            await new Promise((resolve) => {
                server.close(() => resolve());
            });
        }
    };
}
