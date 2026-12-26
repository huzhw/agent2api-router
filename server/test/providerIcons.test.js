import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayClient } from '../src/gatewayClient.js';
import {
    isSafeScriptIconFile,
    isGatewayScriptIconPath,
    indexLocalIconFiles,
    resolveLocalIconForId,
    resolveCustomProviderPreset,
    enrichProviderIcons,
    readLocalIconFiles
} from '../src/providerIcons.js';

const REAL_LOCAL_ICONS = [
    'codearts.png',
    'kimi.svg',
    'kimi-work.svg',
    'minimax-code.svg',
    'minimax-cn.png',
    'officeace.png',
    'opencode-go.png',
    'openai.png',
    'raccoon.png',
    'trae.png',
    'zcode.png'
];

test('脚本图标白名单只放行十六进制哈希图片，拦截路径穿越与非法扩展名', () => {
    assert.equal(isSafeScriptIconFile('33fdbde9f5f8ea57f07203572dd987397da99daf4d101e15ef52b81473463e95.svg'), true);
    assert.equal(isSafeScriptIconFile('3f884bdfe0c3c9ec2ccf519f9b66be666489836d367ce6f2b115c70cac86a194.png'), true);
    assert.equal(isSafeScriptIconFile('../config.json'), false);
    assert.equal(isSafeScriptIconFile('33fdbde9f5f8ea57.js'), false);
    assert.equal(isSafeScriptIconFile('short.svg'), false);
    assert.equal(isSafeScriptIconFile(''), false);

    assert.equal(
        isGatewayScriptIconPath('/plugins/script-icons/c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg'),
        true
    );
    assert.equal(isGatewayScriptIconPath('/api/accounts'), false);
    assert.equal(isGatewayScriptIconPath('data:image/png;base64,AAA'), false);
});

test('accountsIndex 对 /plugins/script-icons/ 保留同源相对路径，不再拼死 127.0.0.1:18795', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (url) => {
        assert.equal(String(url), 'http://127.0.0.1:18795/api/accounts?view=index');
        return Response.json({
            success: true,
            data: {
                providerIcons: {
                    workbuddy: 'data:image/png;base64,AAA',
                    'raccoon-plugin': '/plugins/script-icons/c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg',
                    'other-path': '/static/other.png'
                },
                accountFeatures: {}
            }
        });
    };
    const client = createGatewayClient({
        gateway: { baseUrl: 'http://127.0.0.1:18795' },
        sync: { requestTimeoutMs: 5000 }
    });
    client.setKey('sk-test-secret');
    const res = await client.accountsIndex();
    assert.equal(res.providerIcons.workbuddy, 'data:image/png;base64,AAA');
    assert.equal(
        res.providerIcons['raccoon-plugin'],
        '/plugins/script-icons/c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg'
    );
    assert.equal(res.providerIcons['other-path'], 'http://127.0.0.1:18795/static/other.png');
});

test('fetchScriptIcon 拦截非法文件名、不发送 Authorization 头、拦截非 image 响应', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const seenRequests = [];
    globalThis.fetch = async (url, options) => {
        seenRequests.push({ url: String(url), headers: options.headers });
        if (String(url).endsWith('1111111111111111.svg')) {
            return new Response('{"secret":true}', {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        }
        return new Response('<svg></svg>', {
            status: 200,
            headers: { 'content-type': 'image/svg+xml; charset=utf-8' }
        });
    };
    const client = createGatewayClient({
        gateway: { baseUrl: 'http://127.0.0.1:18795' },
        sync: { requestTimeoutMs: 5000 }
    });
    client.setKey('sk-must-not-leak');

    const bad = await client.fetchScriptIcon('../secret');
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 404);
    assert.equal(seenRequests.length, 0);

    const okRes = await client.fetchScriptIcon('c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.contentType, 'image/svg+xml');
    assert.equal(okRes.body.toString('utf8'), '<svg></svg>');
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].headers, undefined);

    const nonImage = await client.fetchScriptIcon('1111111111111111.svg');
    assert.equal(nonImage.ok, false);
    assert.equal(nonImage.status, 502);
});

test('enrichProviderIcons 完整覆盖 Magpie 缺失图标、跨族继承与自定义渠道保守匹配', () => {
    const rawIcons = {
        workbuddy: 'data:image/png;base64,WB',
        trae: 'data:image/png;base64,TRAE',
        'raccoon-plugin': '/plugins/script-icons/c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg',
        'codearts-plugin': '/plugins/script-icons/33fdbde9f5f8ea57f07203572dd987397da99daf4d101e15ef52b81473463e95.svg',
        'officeace-plugin': '/plugins/script-icons/d8dfedc7508de622f3f8c07a2e7218c1a3d07e67bb6545257b296eb608db603d.png',
        meoo: '/plugins/script-icons/3f884bdfe0c3c9ec2ccf519f9b66be666489836d367ce6f2b115c70cac86a194.png'
    };
    const presetsFromGateway = new Map([
        ['custom-ea99d68e1da3', 'opencode-go']
    ]);
    const channels = [
        { id: 'workbuddy', label: 'WorkBuddy 国内版' },
        { id: 'minimax-code', label: 'MiniMax Code · Magpie' },
        { id: 'minimax-code-global', label: 'MiniMax Code (Global) · Magpie' },
        { id: 'raccoon-plugin', label: '商汤小浣熊 · Magpie' },
        { id: 'trae', label: 'Trae' },
        { id: 'trae-cn', label: 'Trae CN · Magpie' },
        { id: 'codearts-plugin', label: 'CodeArts · Magpie' },
        { id: 'officeace-plugin', label: 'OfficeAce · Magpie' },
        { id: 'zcode-plugin', label: 'ZCode · Magpie' },
        { id: 'meoo', label: '秒悟 Meoo · Magpie' },
        { id: 'custom-ea99d68e1da3', label: 'OpenCode Go' },
        { id: 'custom-f3c964411f2b', label: 'Kimi-Plus订阅' },
        { id: 'custom-c4c7211fe714', label: 'Genpilot DCS' },
        { id: 'custom-000000000001', label: 'My AI Proxy' }
    ];
    const families = new Map([
        ['trae', ['trae', 'trae-cn']],
        ['minimax-code', ['minimax-code', 'minimax-code-global']]
    ]);

    const result = enrichProviderIcons({
        rawIcons,
        presetsFromGateway,
        channels,
        families,
        localIconFiles: REAL_LOCAL_ICONS
    });

    // ① 网关脚本插件保持相对路径（同源代理）
    assert.equal(
        result.icons['raccoon-plugin'],
        '/plugins/script-icons/c2a13261c3bc2d33c61ed6130b88df7247fc61580cfcdfe0925178ec782af09a.svg'
    );
    assert.equal(
        result.icons['codearts-plugin'],
        '/plugins/script-icons/33fdbde9f5f8ea57f07203572dd987397da99daf4d101e15ef52b81473463e95.svg'
    );
    assert.equal(
        result.icons['officeace-plugin'],
        '/plugins/script-icons/d8dfedc7508de622f3f8c07a2e7218c1a3d07e67bb6545257b296eb608db603d.png'
    );
    assert.equal(
        result.icons.meoo,
        '/plugins/script-icons/3f884bdfe0c3c9ec2ccf519f9b66be666489836d367ce6f2b115c70cac86a194.png'
    );

    // ② 同族兄弟继承网关图标：trae-cn 继承 trae
    assert.equal(result.icons['trae-cn'], 'data:image/png;base64,TRAE');

    // ③ 本地文件匹配：minimax-code / minimax-code-global / zcode-plugin 全部拿到真实文件名
    assert.equal(result.presets['minimax-code'], 'minimax-code.svg');
    assert.equal(result.presets['minimax-code-global'], 'minimax-code.svg');
    assert.equal(result.presets['zcode-plugin'], 'zcode.png');

    // ④ 自定义渠道：网关 presetKey 优先；Kimi-Plus订阅 命中 kimi.svg；Genpilot 与泛称 AI 绝不误命中
    assert.equal(result.presets['custom-ea99d68e1da3'], 'opencode-go');
    assert.equal(result.presets['custom-f3c964411f2b'], 'kimi.svg');
    assert.equal(result.presets['custom-c4c7211fe714'], undefined);
    assert.equal(result.presets['custom-000000000001'], undefined);
});

test('resolveLocalIconForId 与 readLocalIconFiles 正确处理真实本地目录与后缀剥离', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-icons-'));
    t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(tmpDir, 'zcode.png'), 'x');
    fs.writeFileSync(path.join(tmpDir, 'kimi.svg'), 'x');
    fs.writeFileSync(path.join(tmpDir, 'readme.txt'), 'x');

    const files = readLocalIconFiles([path.join(tmpDir, 'missing'), tmpDir]);
    const idx = indexLocalIconFiles(files);
    assert.equal(resolveLocalIconForId('zcode-plugin', idx), 'zcode.png');
    assert.equal(resolveLocalIconForId('trae-cn', idx), '');
    assert.equal(resolveCustomProviderPreset('Kimi-Plus订阅', idx), 'kimi.svg');
    assert.equal(resolveCustomProviderPreset('Genpilot DCS', idx), '');
});
