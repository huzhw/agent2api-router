import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJsonlStore } from '../src/jsonlStore.js';

/**
 * 流水内存环启动预热（2026-12-11）：
 * 原来只写盘、不读回，重启后「实时状态 / 换号监控」的最近列表空到有新流量为止。
 * 现在启动时把当天（不够再昨天）的流水尾部读回环形，页面立刻有历史可看。
 */

/** 本地日期戳 YYYYMMDD（与 jsonlStore 的文件名口径一致） */
function dayStamp(date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

/** 往流水文件里写若干行（一行一条 JSON） */
function writeRows(file, rows) {
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

/** 建临时目录与当天 / 昨天的流水文件 */
function makeDirWithFiles(prefix, todayRows, yesterdayRows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-jsonl-'));
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const todayFile = path.join(dir, `${prefix}-${dayStamp(today)}.jsonl`);
    const yesterdayFile = path.join(dir, `${prefix}-${dayStamp(yesterday)}.jsonl`);
    writeRows(todayFile, todayRows);
    writeRows(yesterdayFile, yesterdayRows);
    return { dir, todayFile, yesterdayFile };
}

test('预热：当天与昨天的尾部按新 → 旧读回环形', () => {
    const { dir } = makeDirWithFiles(
        'requests',
        [{ ts: 3, n: 1 }, { ts: 4, n: 2 }, { ts: 5, n: 3 }],
        [{ ts: 1, n: -2 }, { ts: 2, n: -1 }]
    );
    try {
        const store = createJsonlStore({ prefix: 'requests', keep: 4, keepDays: 7, dir });
        const loaded = store.preload();
        assert.equal(loaded, 4, '环形上限 4 条');
        const rows = store.recentEntries(10);
        assert.deepEqual(rows.map(row => row.n), [3, 2, 1, -1], '新 → 旧，跨天接上');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('预热：坏行跳过，不影响其余行', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-jsonl-'));
    try {
        const now = new Date();
        const file = path.join(dir, `requests-${dayStamp(now)}.jsonl`);
        fs.writeFileSync(file, '{"ts":1,"n":1}\n坏行\n{"ts":2,"n":2}\n', 'utf8');
        const store = createJsonlStore({ prefix: 'requests', keep: 10, keepDays: 7, dir });
        store.preload();
        assert.deepEqual(store.recentEntries(10).map(row => row.n), [2, 1], '坏行跳过，其余照读');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('预热：环形里已经有新行时不再重读（不冲掉刚记的）', () => {
    const { dir } = makeDirWithFiles('requests', [{ ts: 3, n: 1 }], []);
    try {
        const store = createJsonlStore({ prefix: 'requests', keep: 10, keepDays: 7, dir });
        store.preload();
        store.record({ n: 99 });
        const again = store.preload();
        assert.equal(again, 0, '环形非空时预热不生效');
        assert.equal(store.recentEntries(10)[0].n, 99, '刚记的行还在最前面');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('预热：没有流水文件时按空处理（不抛异常）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-jsonl-'));
    try {
        const store = createJsonlStore({ prefix: 'requests', keep: 10, keepDays: 7, dir });
        assert.equal(store.preload(), 0);
        assert.deepEqual(store.recentEntries(10), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
