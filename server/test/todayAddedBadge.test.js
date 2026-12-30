import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTodayAddedBadge, beijingDayKey } from '../../shared/todayAddedBadge.js';

const TODAY = '2026-12-30';

test('北京日期键：按 Asia/Shanghai 划分，跨 UTC 零点边界正确', () => {
    // UTC 2026-12-29 16:30 = 北京 2026-12-30 00:30
    assert.equal(beijingDayKey(Date.UTC(2026, 11, 29, 16, 30)), '2026-12-30');
    // UTC 2026-12-29 15:59 = 北京 2026-12-29 23:59
    assert.equal(beijingDayKey(Date.UTC(2026, 11, 29, 15, 59)), '2026-12-29');
});

test('兼容链第一级：台账 added > 0 时优先用原主口径，文案与悬浮说明保持原样', () => {
    const view = resolveTodayAddedBadge({
        ledgerRow: { added: 50, added_kind: 'curve', checkin_credit: 50, unit: '积分' },
        customEntry: { todayDone: true, lastResult: { dayKey: TODAY, credit: 300 } },
        todayDayKey: TODAY
    });
    assert.equal(view.source, 'added');
    assert.equal(view.text, '今日 +50 积分');
    assert.ok(view.title.includes('今日新增 50 积分'));
    assert.ok(view.title.includes('其中签到所得 50 积分'));
    assert.ok(view.title.includes('口径：当日新增 = 余额涨的那部分，含签到 / 赠送 / 充值'));
});

test('兼容链第一级：fixed 档位保留原「值转借」提示与单位', () => {
    const view = resolveTodayAddedBadge({
        ledgerRow: { added: 50, added_kind: 'fixed', checkin_credit: 50, unit: null },
        todayDayKey: TODAY
    });
    assert.equal(view.source, 'added');
    assert.equal(view.text, '今日 +50 积分');
    assert.ok(view.title.includes('值转借'));
});

test('兼容链第二级：added=0 但 checkin_credit 有值（MiniMax Code 场景）回落显示签到所得', () => {
    const view = resolveTodayAddedBadge({
        ledgerRow: { added: 0, added_kind: 'settled', checkin_credit: 400, unit: 'credits' },
        todayDayKey: TODAY
    });
    assert.equal(view.source, 'checkin');
    assert.equal(view.text, '今日 +400 credits');
    assert.ok(view.title.includes('当前显示：今日签到所得 400 credits'));
    assert.ok(view.title.includes('不等于当日余额总新增'));
});

test('兼容链第二级：added 为 null（缺采样算不出）也可回落 checkin_credit', () => {
    const view = resolveTodayAddedBadge({
        ledgerRow: { added: null, added_kind: '', checkin_credit: 1000, unit: 'credits' },
        todayDayKey: TODAY
    });
    assert.equal(view.source, 'checkin');
    assert.equal(view.text, '今日 +1000 credits');
    assert.ok(view.title.includes('缺采样'));
});

test('兼容链第三级：台账无有效值时回落自定义签到今日积分（小浣熊场景）', () => {
    const customEntry = {
        todayDone: true,
        lastResult: { dayKey: TODAY, status: 'already_claimed', credit: 500 }
    };
    // 场景 A：完全没有台账行
    const noRow = resolveTodayAddedBadge({ ledgerRow: null, customEntry, todayDayKey: TODAY });
    assert.equal(noRow.source, 'custom');
    assert.equal(noRow.text, '今日 +500 积分');
    assert.ok(noRow.title.includes('不进每日签到队列'));

    // 场景 B：有台账行但 added=0 且 checkin_credit 为 null
    const emptyCredit = resolveTodayAddedBadge({
        ledgerRow: { added: 0, checkin_credit: null, unit: '积分' },
        customEntry,
        todayDayKey: TODAY
    });
    assert.equal(emptyCredit.source, 'custom');
    assert.equal(emptyCredit.text, '今日 +500 积分');
});

test('兼容链第三级防过期：dayKey 不是今天、todayDone=false、todayDayKey 为空都不认', () => {
    const stale = resolveTodayAddedBadge({
        customEntry: { todayDone: true, lastResult: { dayKey: '2026-12-29', credit: 300 } },
        todayDayKey: TODAY
    });
    assert.equal(stale.source, 'none');
    assert.equal(stale.text, '');

    const notDone = resolveTodayAddedBadge({
        customEntry: { todayDone: false, lastResult: { dayKey: TODAY, credit: 300 } },
        todayDayKey: TODAY
    });
    assert.equal(notDone.source, 'none');

    const emptyToday = resolveTodayAddedBadge({
        customEntry: { todayDone: true, lastResult: { dayKey: TODAY, credit: 300 } },
        todayDayKey: ''
    });
    assert.equal(emptyToday.source, 'none');
});

test('三档都无正数时不显示徽章，绝不拿 0 或负数冒充', () => {
    const cases = [
        {},
        { ledgerRow: { added: 0, checkin_credit: 0 } },
        { ledgerRow: { added: -5, checkin_credit: -10 } },
        { ledgerRow: { added: 'abc', checkin_credit: '' } },
        { ledgerRow: { added: null, checkin_credit: null }, customEntry: { todayDone: true, lastResult: { dayKey: TODAY, credit: null } } }
    ];
    for (const input of cases) {
        const view = resolveTodayAddedBadge({ ...input, todayDayKey: TODAY });
        assert.equal(view.source, 'none');
        assert.equal(view.text, '');
        assert.equal(view.title, '');
    }
});

test('自定义 formatAmount 生效于三档展示', () => {
    const fmt = (n) => Number(n).toFixed(2);
    assert.equal(resolveTodayAddedBadge({ ledgerRow: { added: 12.5, unit: '积分' }, todayDayKey: TODAY, formatAmount: fmt }).text, '今日 +12.50 积分');
    assert.equal(resolveTodayAddedBadge({ ledgerRow: { added: 0, checkin_credit: 400, unit: 'credits' }, todayDayKey: TODAY, formatAmount: fmt }).text, '今日 +400.00 credits');
    assert.equal(resolveTodayAddedBadge({ customEntry: { todayDone: true, lastResult: { dayKey: TODAY, credit: 300 } }, todayDayKey: TODAY, formatAmount: fmt }).text, '今日 +300.00 积分');
});
