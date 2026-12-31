import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
    beijingParts,
    isValidHm,
    normalizeCustomCheckinConfigPatch,
    shouldSkipInEvening,
    createCustomCheckin
} from '../src/customCheckin/index.js';
import { classifyClaimAction, claimStatusLabel } from '../src/customCheckin/claimRunner.js';
import { parseYimaResponse, recognizeYimaSlideDistance } from '../src/customCheckin/yimaClient.js';
import { resolveAccountProxyPolicy, parseProxyPoolItems } from '../src/customCheckin/proxyPolicy.js';
import {
    encryptRaccoonCredential,
    isBillCreatedOnDay,
    parseTodayGrantBills,
    resolveCustomBrowsersDir
} from '../src/customCheckin/browserSession.js';

/**
 * 自定义签到（05-19）单元测试：全部只测纯函数与内存 mock 调度，绝不启动浏览器、不访问真实网关或云码。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('北京时间换算：UTC 跨日边界准确落到北京日期与 HH:mm', () => {
    const ms = Date.UTC(2026, 11, 29, 16, 5, 0); // UTC 2026-12-29 16:05 = 北京 2026-12-30 00:05
    const p = beijingParts(ms);
    assert.equal(p.date, '2026-12-30');
    assert.equal(p.hm, '00:05');
    assert.equal(p.minutes, 5);
});

test('配置校验：HH:mm 严格 24 小时制，布尔开关，主轮与补跑不可同刻', () => {
    assert.equal(isValidHm('09:30'), true);
    assert.equal(isValidHm('23:59'), true);
    assert.equal(isValidHm('24:00'), false);
    assert.equal(isValidHm('9:30'), false);
    assert.equal(isValidHm('09:60'), false);

    const cur = { enabled: true, mainTime: '09:30', eveningTime: '18:40' };
    const next = normalizeCustomCheckinConfigPatch({ mainTime: '10:00', enabled: false }, cur);
    assert.equal(next.mainTime, '10:00');
    assert.equal(next.enabled, false);
    assert.equal(next.eveningTime, '18:40');

    assert.throws(() => normalizeCustomCheckinConfigPatch({ mainTime: '25:00' }, cur), /主轮时间格式/);
    assert.throws(() => normalizeCustomCheckinConfigPatch({ enabled: 'yes' }, cur), /布尔值/);
    assert.throws(() => normalizeCustomCheckinConfigPatch({ eveningTime: '09:30' }, cur), /不能相同/);
});

test('补跑跳过判断：只按「北京今天已领成」跳过，昨天的已领不算、今天失败要补', () => {
    const today = '2026-12-30';
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'claimed' }, today), true);
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'already_claimed' }, today), true);
    assert.equal(shouldSkipInEvening({ dayKey: today, status: 'failed' }, today), false);
    assert.equal(shouldSkipInEvening({ dayKey: '2026-12-29', status: 'claimed' }, today), false);
    assert.equal(shouldSkipInEvening(null, today), false);
});

test('daily-claim 返回码分级：成功读积分，缺积分写 null 不冒充 0，1000204/1000205/1000206/1000207 各归各位', () => {
    const ok = classifyClaimAction(200, { code: 0, data: { status: 'claimed', granted_points: 300, available_points: 1286 } });
    assert.equal(ok.action, 'success');
    assert.equal(ok.credit, 300);
    assert.equal(ok.remaining, 1286);

    const okNoCredit = classifyClaimAction(200, { code: 0, data: { status: 'claimed' } });
    assert.equal(okNoCredit.action, 'success');
    assert.equal(okNoCredit.credit, null);
    assert.equal(okNoCredit.remaining, null);

    assert.equal(classifyClaimAction(200, { code: 1000201, message: 'captcha_invalid' }).action, 'retry');
    assert.equal(classifyClaimAction(200, { code: 1000204 }).action, 'already');
    assert.equal(classifyClaimAction(200, { code: 1000205 }).action, 'processing');
    assert.equal(classifyClaimAction(200, { code: 1000206 }).action, 'retry');
    assert.equal(classifyClaimAction(200, { code: 1000207 }).action, 'retry');
    assert.equal(classifyClaimAction(500, null).action, 'retry');

    assert.equal(claimStatusLabel('claimed'), '领取成功');
    assert.equal(claimStatusLabel('skipped_proxy'), '代理不可用已跳过');
});

test('云码响应解析与候选类型回退：10004 换下一类型，余额不足/权限错误直接停止不换类型', async () => {
    const t10004 = parseYimaResponse({ code: 10004, msg: '无此验证类型' });
    assert.equal(t10004.typeNotSupported, true);
    assert.equal(t10004.fatal, false);

    const tFatal = parseYimaResponse({ code: 10002 });
    assert.equal(tFatal.fatal, true);

    const tOk = parseYimaResponse({ code: 10000, data: { code: 10000, data: '137' } });
    assert.equal(tOk.ok, true);
    assert.equal(tOk.distance, 137);

    // mock：20226 不支持，22222 返回 142
    const calls = [];
    const usableRef = { type: '' };
    const rec = await recognizeYimaSlideDistance({
        token: 'fake-token',
        imageBuffer: Buffer.from('fake-png'),
        log: () => {},
        usableTypeRef: usableRef,
        postJson: async (apiPath, body) => {
            calls.push(body.type);
            if (body.type === '20226') {
                return { code: 10004, msg: '无此验证类型' };
            }
            return { code: 10000, data: { code: 10000, data: '142' } };
        }
    });
    assert.equal(rec.distance, 142);
    assert.equal(rec.type, '22222');
    assert.deepEqual(calls, ['20226', '22222']);
    assert.equal(usableRef.type, '22222');

    // mock：余额不足直接抛错且只调用 1 次
    let fatalCalls = 0;
    await assert.rejects(
        recognizeYimaSlideDistance({
            token: 'fake-token',
            imageBuffer: Buffer.from('x'),
            log: () => {},
            usableTypeRef: { type: '' },
            postJson: async () => {
                fatalCalls += 1;
                return { code: 10002, msg: '余额不足' };
            }
        }),
        /余额不足/
    );
    assert.equal(fatalCalls, 1);
});

test('出口代理策略：直连放行、代理池账密正确组装且标签不含密码、节点缺失/停用绝不回退直连', () => {
    const direct = resolveAccountProxyPolicy({ proxy: { config: { source: 'direct' } } }, []);
    assert.equal(direct.available, true);
    assert.equal(direct.proxyConfig, null);

    const pool = [
        { id: 'px1', name: '腾讯云节点A', protocol: 'socks5', host: '1.2.3.4', port: 3330, username: 'u1', password: 'secret-pass-xyz', enabled: true },
        { id: 'px2', name: '停用节点', protocol: 'socks5', host: '5.6.7.8', port: 3330, enabled: false }
    ];
    const okPool = resolveAccountProxyPolicy({ proxy: { config: { source: 'pool', proxyId: 'px1' } } }, pool);
    assert.equal(okPool.available, true);
    assert.equal(okPool.proxyConfig.server, 'socks5://1.2.3.4:3330');
    assert.equal(okPool.proxyConfig.username, 'u1');
    assert.equal(okPool.proxyConfig.password, 'secret-pass-xyz');
    assert.equal(okPool.label.includes('secret-pass-xyz'), false);

    const missing = resolveAccountProxyPolicy({ proxy: { config: { source: 'pool', proxyId: 'px-missing' } } }, pool);
    assert.equal(missing.available, false);
    assert.equal(missing.proxyConfig, null);

    const disabled = resolveAccountProxyPolicy({ proxy: { config: { source: 'pool', proxyId: 'px2' } } }, pool);
    assert.equal(disabled.available, false);

    const noId = resolveAccountProxyPolicy({ proxy: { config: { source: 'pool' } } }, pool);
    assert.equal(noId.available, false);

    assert.deepEqual(parseProxyPoolItems(JSON.stringify({ items: pool })), pool);
    assert.deepEqual(parseProxyPoolItems('bad-json'), []);
});

test('账单时间归属北京时间日判断与今日发放汇总', () => {
    // UTC 2026-12-29 16:10 = 北京 2026-12-30 00:10
    assert.equal(isBillCreatedOnDay('2026-12-29T16:10:00Z', '2026-12-30'), true);
    assert.equal(isBillCreatedOnDay('2026-12-29T16:10:00Z', '2026-12-29'), false);
    assert.equal(isBillCreatedOnDay('2026-12-30 08:00:00', '2026-12-30'), true);

    const bills = parseTodayGrantBills({
        code: 0,
        data: {
            items: [
                { biz_type: 'daily_grant', points: 300, created_at: '2026-12-30T09:00:00' },
                { biz_type: 'daily_grant', points: 500, created_at: '2026-12-30T10:00:00' },
                { biz_type: 'reward_grant', points: 50, created_at: '2026-12-30T11:00:00' },
                { biz_type: 'daily_grant', points: 300, created_at: '2026-12-29T09:00:00' }
            ]
        }
    }, '2026-12-30');
    assert.equal(bills.ok, true);
    assert.equal(bills.hasDailyGrant, true);
    assert.equal(bills.dailyGrantPoints, 800);
    assert.equal(bills.todayGrantPoints, 850);
});

test('密码 AES-128-CFB 加密：IV 前置、无填充密文长度与明文一致、可解密还原、每次 IV 随机不同', () => {
    const key = Buffer.from('senseraccoon2023', 'utf8');
    const pwd = 'LOVElove1019';
    const b64 = encryptRaccoonCredential(pwd);
    const raw = Buffer.from(b64, 'base64');
    assert.equal(raw.length, 16 + Buffer.byteLength(pwd, 'utf8'));
    const iv = raw.subarray(0, 16);
    const decipher = crypto.createDecipheriv('aes-128-cfb', key, iv);
    const plain = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8');
    assert.equal(plain, pwd);
    assert.notEqual(encryptRaccoonCredential(pwd), encryptRaccoonCredential(pwd));
});

test('浏览器根目录解析：显式参数 > PLAYWRIGHT_BROWSERS_PATH 环境变量 > data/custom-checkin-browsers', () => {
    const prev = process.env.PLAYWRIGHT_BROWSERS_PATH;
    try {
        const userDataDir = path.resolve('/srv/router/server/data/custom-checkin-profiles/3414');
        process.env.PLAYWRIGHT_BROWSERS_PATH = '';
        assert.equal(resolveCustomBrowsersDir(userDataDir), path.resolve('/srv/router/server/data/custom-checkin-browsers'));

        process.env.PLAYWRIGHT_BROWSERS_PATH = '/custom/pw-env';
        assert.equal(resolveCustomBrowsersDir(userDataDir), path.resolve('/custom/pw-env'));

        assert.equal(resolveCustomBrowsersDir(userDataDir, '/explicit/dir'), path.resolve('/explicit/dir'));
    } finally {
        if (prev === undefined) {
            delete process.env.PLAYWRIGHT_BROWSERS_PATH;
        } else {
            process.env.PLAYWRIGHT_BROWSERS_PATH = prev;
        }
    }
});

test('模块运行锁与接口脱敏：并发手动触发第二次判 running；密码与 token 绝不出现在 status JSON', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
    const secretToken = 'yima-SECRET-token-12345';
    const secretPwd = 'Pwd-SECRET-98765';
    fs.writeFileSync(path.join(tmpDir, 'custom-checkin-secrets.json'), JSON.stringify({
        yimaToken: secretToken,
        passwords: { '19300003414': secretPwd },
        bindings: [
            { gatewayAccountId: 'acct-1', phone: '19300003414', nickname: 'H副-3414' }
        ]
    }), 'utf8');

    // mock 网关与网关库：accounts 返回不含绑定 id 的账号，使批量任务快速落入「未找到绑定账号」分支而不启动浏览器
    const fakeClient = {
        setKey() {},
        async accounts() {
            return { accounts: [] };
        }
    };
    const fakeWithDb = (fn) => fn({
        prepare() {
            return { get() { return { value: '{"items":[]}' }; } };
        }
    });
    const logs = [];
    const mod = createCustomCheckin({
        dataDir: tmpDir,
        logLine: (tag, msg) => logs.push(tag + ':' + msg),
        gatewayClient: fakeClient,
        withGatewayDb: fakeWithDb,
        readKey: () => 'fake-gw-key'
    });

    try {
        const s0 = mod.status();
        assert.equal(s0.secrets.hasYimaToken, true);
        assert.equal(s0.accounts.length, 1);
        assert.equal(s0.accounts[0].phoneMasked, '193****3414');
        assert.equal(s0.accounts[0].hasPassword, true);

        const r1 = mod.runNow({ tails: ['3414'] });
        assert.equal(r1.ok, true);
        const r2 = mod.runNow({ tails: ['3414'] });
        assert.equal(r2.ok, false);
        assert.equal(r2.reason, 'running');

        // 等后台批次跑完（无匹配网关账号，不开浏览器，毫秒级结束）
        for (let i = 0; i < 40; i++) {
            await sleep(25);
            if (!mod.status().running) {
                break;
            }
        }
        const sDone = mod.status();
        assert.equal(sDone.running, null);

        // 人为把密码塞到结果 message 中，验证接口出口统一脱敏
        const stateFile = path.join(tmpDir, 'custom-checkin-state.json');
        const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        st.results['acct-1'].message = '异常回显了密码 ' + secretPwd + ' 与 token ' + secretToken;
        fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');
        // 重新加载模块读取磁盘 state
        const mod2 = createCustomCheckin({
            dataDir: tmpDir,
            logLine: () => {},
            gatewayClient: fakeClient,
            withGatewayDb: fakeWithDb,
            readKey: () => 'fake-gw-key'
        });
        const dumped = JSON.stringify(mod2.status());
        assert.equal(dumped.includes(secretPwd), false);
        assert.equal(dumped.includes(secretToken), false);

        // 密钥保存按尾号传键时归一到完整手机号；不匹配的尾号拒绝写入
        const saveOk = mod2.saveSecretsInput({ passwords: { '3414': 'New-Pwd-2026' } });
        assert.equal(saveOk.ok, true);
        const savedRaw = JSON.parse(fs.readFileSync(path.join(tmpDir, 'custom-checkin-secrets.json'), 'utf8'));
        assert.equal(savedRaw.passwords['19300003414'], 'New-Pwd-2026');
        assert.equal(savedRaw.passwords['3414'], undefined);

        const saveBad = mod2.saveSecretsInput({ passwords: { '9999': 'Should-Not-Save' } });
        assert.equal(saveBad.ok, false);
        const savedRaw2 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'custom-checkin-secrets.json'), 'utf8'));
        assert.equal(savedRaw2.passwords['9999'], undefined);
        mod2.stop();
    } finally {
        mod.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
