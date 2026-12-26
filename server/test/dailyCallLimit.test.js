import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    beijingDateKey,
    nextBeijingDayStartMs,
    normalizeDailyCallLimit,
    validateDailyCallLimitInput,
    evaluateDailyCallLimit,
    createDailyCallLimit
} from '../src/dailyCallLimit.js';
import { normalizeRouting } from '../src/routingStore.js';
import { DEFAULTS } from '../src/config.js';

/** 临时目录 + 测试结束自动清理（不碰 server/data 真文件） */
function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-call-limit-'));
    t.after(() => {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch {
            // 清理失败不影响断言结果
        }
    });
    return dir;
}

test('出厂默认关闭，normalize 剔除 0 / 负数 / 小数 / 非数字 / 空键', () => {
    assert.deepEqual(DEFAULTS.routing.dailyCallLimit, { enabled: false, providers: {} });
    assert.deepEqual(normalizeDailyCallLimit(undefined), { enabled: false, providers: {} });
    const got = normalizeDailyCallLimit({
        enabled: true,
        providers: {
            ' DuMate ': 100,
            zero: 0,
            neg: -5,
            float: 10.5,
            huge: 999999999,
            bad: 'abc',
            '': 50
        }
    });
    assert.equal(got.enabled, true);
    assert.deepEqual(got.providers, { dumate: 100 });
});

test('validateDailyCallLimitInput：非法入参报中文错误不静默丢，合法入参通过', () => {
    assert.equal(validateDailyCallLimitInput(null).ok, false);
    assert.equal(validateDailyCallLimitInput([]).ok, false);
    assert.equal(validateDailyCallLimitInput({ enabled: 'yes' }).ok, false);
    assert.equal(validateDailyCallLimitInput({ providers: [] }).ok, false);
    const zeroVal = validateDailyCallLimitInput({ enabled: true, providers: { dumate: 0 } });
    assert.equal(zeroVal.ok, false);
    assert.match(zeroVal.error, /dumate/);

    const ok = validateDailyCallLimitInput({ enabled: true, providers: { ' DuMate ': 120 } });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { enabled: true, providers: { dumate: 120 } });
});

test('routingStore.normalizeRouting：dailyCallLimit 进 JSON 归一白名单并热形状稳定', () => {
    const got = normalizeRouting({
        dailyCallLimit: { enabled: true, providers: { dumate: 88, bad: -1 } }
    });
    assert.deepEqual(got.dailyCallLimit, { enabled: true, providers: { dumate: 88 } });
});

test('evaluateDailyCallLimit：全局关 / 族未列不限；达到上限判 blocked 并算剩余与恢复时刻', () => {
    const nowMs = Date.parse('2026-12-26T15:00:00.000Z'); // 北京时间 2026-12-26 23:00
    const off = evaluateDailyCallLimit({ enabled: false, providers: { dumate: 10 } }, 'dumate', 20, nowMs);
    assert.equal(off.active, false);
    assert.equal(off.blocked, false);

    const unlisted = evaluateDailyCallLimit({ enabled: true, providers: { trae: 5 } }, 'dumate', 100, nowMs);
    assert.equal(unlisted.active, false);
    assert.equal(unlisted.blocked, false);

    const notYet = evaluateDailyCallLimit({ enabled: true, providers: { dumate: 10 } }, 'dumate', 9, nowMs);
    assert.equal(notYet.active, true);
    assert.equal(notYet.blocked, false);
    assert.equal(notYet.remaining, 1);

    const hit = evaluateDailyCallLimit({ enabled: true, providers: { dumate: 10 } }, 'dumate', 10, nowMs);
    assert.equal(hit.blocked, true);
    assert.equal(hit.remaining, 0);
    // 北京时间次日 00:00 = UTC 2026-12-26T16:00:00.000Z
    assert.equal(hit.nextResetAt, Date.parse('2026-12-26T16:00:00.000Z'));
    assert.equal(beijingDateKey(nowMs), '2026-12-26');
    assert.equal(beijingDateKey(hit.nextResetAt), '2026-12-27');
});

test('createDailyCallLimit：内存计数、落盘恢复、按渠道族归键、跨北京时间零点自动清零', (t) => {
    const dir = tempDir(t);
    const stateFile = path.join(dir, 'daily-call-limit.json');
    let clock = Date.parse('2026-12-26T15:30:00.000Z'); // 北京 23:30
    const config = {
        routing: {
            dailyCallLimit: { enabled: true, providers: { dumate: 3 } }
        }
    };
    const famOf = (p) => String(p).replace(/^agent2api::/, '');
    const c1 = createDailyCallLimit({ config, familyKeyOf: famOf, now: () => clock, stateFile, flushIntervalMs: 0 });

    assert.equal(c1.evaluateFor({ id: 'a1', provider: 'dumate' }).blocked, false);
    assert.equal(c1.record('a1'), 1);
    assert.equal(c1.record('a1'), 2);
    assert.equal(c1.evaluateFor({ id: 'a1', provider: 'dumate' }).count, 2);
    assert.equal(c1.record('a1'), 3);
    const third = c1.evaluateFor({ id: 'a1', provider: 'dumate' });
    assert.equal(third.blocked, true, '达到 3 次即封顶');
    assert.equal(c1.evaluateFor({ id: 'a2', provider: 'dumate' }).blocked, false, '同族另一个号不受影响');
    assert.equal(c1.evaluateFor({ id: 'b1', provider: 'trae' }).active, false, '未配置族不受限');

    // 定时落盘前不强制写，但调用 flush 后必须能从新实例恢复当天计数
    assert.equal(fs.existsSync(stateFile), false, '未 flush 前不逐笔写盘');
    c1.flush();
    const c2 = createDailyCallLimit({ config, familyKeyOf: famOf, now: () => clock, stateFile, flushIntervalMs: 0 });
    assert.equal(c2.evaluateFor({ id: 'a1', provider: 'dumate' }).count, 3, '重启恢复当天已落盘计数');
    assert.equal(c2.evaluateFor({ id: 'a1', provider: 'dumate' }).blocked, true);

    // 推进到北京时间次日 00:00 之后：显式跨天清零并恢复
    clock = nextBeijingDayStartMs(Date.parse('2026-12-26T15:30:00.000Z')) + 1000;
    assert.equal(c2.evaluateFor({ id: 'a1', provider: 'dumate' }).count, 0);
    assert.equal(c2.evaluateFor({ id: 'a1', provider: 'dumate' }).blocked, false);
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.date, beijingDateKey(clock), '跨天重置立即落盘新日期');

    c1.stop();
    c2.stop();
});
