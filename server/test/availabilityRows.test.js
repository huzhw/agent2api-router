import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAvailabilityRows, summarizeTiers } from '../src/availabilityRows.js';
import { buildChannelTierGate, TIER_NORMAL, TIER_CANDIDATE, TIER_BACKUP } from '../../shared/channelTier.js';
import { rawChannelIdOf } from '../../shared/accessKey.js';

/**
 * 可用渠道读数：逐条表「一族一行」，加按梯队汇总的「可用 / 分母」。
 *
 * 逐条表四档状态：available（正常梯队能接，按调度顺序）/ candidate（第二梯队能接，单独一档）/
 * backup（第三梯队能接，单独一档）/ blocked（接不了，带原因码）。族去重是关键：
 * 同族两个成员共享运行态，只能算一条渠道。
 *
 * 汇总三档分母按梯队拆开：正常梯队分母不含候选 / 备选族，三档不相加。
 */

/** 族表：族键 → 成员复合键 */
function familyMapOf(entries) {
    return new Map(entries);
}

/** 造一个正常梯队探测结果 */
function normalOf({ providers = [], rejectedRows = [], droppedRows = [] } = {}) {
    return {
        probe: true,
        providers,
        rejected: [],
        dropped: [],
        rejectedRows,
        droppedRows
    };
}

/** 造一个候选梯队探测结果 */
function candidateOf({ providers = [], rejectedRows = [], droppedRows = [] } = {}) {
    return normalOf({ providers, rejectedRows, droppedRows });
}

test('可用渠道表：可用渠道按调度顺序排在前，行数与分母一致', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::b', ['agent2api::b']],
        ['agent2api::c', ['agent2api::c']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({
            providers: [
                { provider: 'agent2api::b', model: 'mb', accounts: 2 },
                { provider: 'agent2api::a', model: 'ma', accounts: 1 }
            ]
        }),
        candidates: candidateOf(),
        families: new Set(['agent2api::a', 'agent2api::b', 'agent2api::c']),
        familyMap,
        candidateConfigured: false
    });

    assert.equal(rows.length, 3, '三族三行：可用的两条 + 接不了的一条');
    assert.equal(rows[0].family, 'agent2api::b', '第一条是调度顺序里的头一个（真会打的那条）');
    assert.equal(rows[0].state, 'available');
    assert.equal(rows[0].accounts, 2);
    assert.equal(rows[1].family, 'agent2api::a');
    assert.equal(rows[2].family, 'agent2api::c');
    assert.equal(rows[2].state, 'blocked');
});

test('可用渠道表：同族两个成员只算一行（族去重与 available / total 同口径）', () => {
    const familyMap = familyMapOf([
        ['agent2api::trae', ['agent2api::trae', 'agent2api::trae-cn']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({
            providers: [{ provider: 'agent2api::trae-cn', model: 'mt', accounts: 3 }]
        }),
        candidates: candidateOf(),
        families: new Set(['agent2api::trae']),
        familyMap,
        candidateConfigured: false
    });

    assert.equal(rows.length, 1, '一族一行，不按成员拆成两行');
    assert.equal(rows[0].family, 'agent2api::trae');
    assert.deepEqual(rows[0].members, ['agent2api::trae', 'agent2api::trae-cn'], '成员列出来供页面展开');
    assert.equal(rows[0].state, 'available');
});

test('可用渠道表：接不了的渠道带原因码，渠道级原因压过成员级', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::b', ['agent2api::b']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({
            rejectedRows: [{ provider: 'agent2api::a', reason: 'channelCooling', detail: '渠道退避中' }],
            droppedRows: [{ provider: 'agent2api::b', model: 'mb', reason: 'noUsableAccount', detail: '该条目下没有过门卫的账号' }]
        }),
        candidates: candidateOf(),
        families: new Set(['agent2api::a', 'agent2api::b']),
        familyMap,
        candidateConfigured: false
    });

    const cooling = rows.find(row => row.family === 'agent2api::a');
    assert.equal(cooling.reason, 'channelCooling');
    assert.equal(cooling.detail, '渠道退避中');

    const noAccount = rows.find(row => row.family === 'agent2api::b');
    assert.equal(noAccount.reason, 'noUsableAccount');
    assert.equal(noAccount.state, 'blocked');
});

test('可用渠道表：候选梯队单独一档，不混进可用数', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::cand', ['agent2api::cand']]
    ]);
    const rows = buildAvailabilityRows({
        // 正常梯队探测：候选族被记成 candidateHeld（正常渠道能接时不参与选路）
        normal: normalOf({
            providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }],
            rejectedRows: [{ provider: 'agent2api::cand', reason: 'candidateHeld', detail: '候选渠道：正常渠道能接时不参与选路' }]
        }),
        candidates: candidateOf({
            providers: [{ provider: 'agent2api::cand', model: 'mc', accounts: 4 }]
        }),
        families: new Set(['agent2api::a', 'agent2api::cand']),
        familyMap,
        candidateConfigured: true
    });

    const available = rows.filter(row => row.state === 'available');
    const candidate = rows.filter(row => row.state === 'candidate');
    assert.equal(available.length, 1, '可用只有一条（候选不算）');
    assert.equal(candidate.length, 1, '候选单独一档');
    assert.equal(candidate[0].family, 'agent2api::cand');
    assert.equal(candidate[0].candidate, true);
    assert.equal(candidate[0].accounts, 4);
});

test('可用渠道表：候选族接不了时，原因取候选梯队的，不写「候选渠道不参与选路」', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::cand', ['agent2api::cand']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({
            providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }],
            rejectedRows: [{ provider: 'agent2api::cand', reason: 'candidateHeld', detail: '候选渠道：正常渠道能接时不参与选路' }]
        }),
        candidates: candidateOf({
            droppedRows: [{ provider: 'agent2api::cand', model: 'mc', reason: 'noUsableAccount', detail: '该条目下没有过门卫的账号' }]
        }),
        families: new Set(['agent2api::a', 'agent2api::cand']),
        familyMap,
        candidateConfigured: true
    });

    const cand = rows.find(row => row.family === 'agent2api::cand');
    assert.equal(cand.state, 'blocked');
    assert.equal(cand.reason, 'noUsableAccount', '原因说「号过不了门卫」，不是「不参与选路」');
    assert.equal(cand.candidate, true, '仍标出它是候选族');
});

test('可用渠道表：没配候选名单时，候选梯队的结果不出现', () => {
    const familyMap = familyMapOf([['agent2api::a', ['agent2api::a']]]);
    const rows = buildAvailabilityRows({
        normal: normalOf({ providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }] }),
        candidates: candidateOf({ providers: [{ provider: 'agent2api::x', model: 'mx', accounts: 1 }] }),
        families: new Set(['agent2api::a']),
        familyMap,
        candidateConfigured: false
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'available');
});

test('可用渠道表：备选梯队单独一档，不混进可用数与候选数', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::cand', ['agent2api::cand']],
        ['agent2api::bak', ['agent2api::bak']]
    ]);
    const rows = buildAvailabilityRows({
        // 正常梯队探测：候选族记 candidateHeld、备选族记 backupHeld
        normal: normalOf({
            providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }],
            rejectedRows: [
                { provider: 'agent2api::cand', reason: 'candidateHeld', detail: '候选渠道：正常渠道能接时不参与选路' },
                { provider: 'agent2api::bak', reason: 'backupHeld', detail: '备选渠道：正常与候选渠道能接时不参与选路' }
            ]
        }),
        candidates: candidateOf({
            providers: [{ provider: 'agent2api::cand', model: 'mc', accounts: 4 }]
        }),
        backups: candidateOf({
            providers: [{ provider: 'agent2api::bak', model: 'mb', accounts: 2 }]
        }),
        families: new Set(['agent2api::a', 'agent2api::cand', 'agent2api::bak']),
        familyMap,
        candidateConfigured: true,
        backupConfigured: true
    });

    assert.equal(rows.filter(row => row.state === 'available').length, 1, '可用只有一条');
    assert.equal(rows.filter(row => row.state === 'candidate').length, 1, '候选单独一档');
    const backup = rows.filter(row => row.state === 'backup');
    assert.equal(backup.length, 1, '备选单独一档');
    assert.equal(backup[0].family, 'agent2api::bak');
    assert.equal(backup[0].backup, true, '备选行标出 backup');
    assert.equal(backup[0].candidate, false, '备选行不标 candidate');
    assert.equal(backup[0].accounts, 2);
});

test('可用渠道表：备选族接不了时，原因取备选梯队的，不写「备选渠道不参与选路」', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::bak', ['agent2api::bak']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({
            providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }],
            rejectedRows: [{ provider: 'agent2api::bak', reason: 'backupHeld', detail: '备选渠道：正常与候选渠道能接时不参与选路' }]
        }),
        candidates: candidateOf(),
        backups: candidateOf({
            droppedRows: [{ provider: 'agent2api::bak', model: 'mb', reason: 'noUsableAccount', detail: '该条目下没有过门卫的账号' }]
        }),
        families: new Set(['agent2api::a', 'agent2api::bak']),
        familyMap,
        candidateConfigured: false,
        backupConfigured: true
    });

    const bak = rows.find(row => row.family === 'agent2api::bak');
    assert.equal(bak.state, 'blocked');
    assert.equal(bak.reason, 'noUsableAccount', '原因说「号过不了门卫」，不是「不参与选路」');
    assert.equal(bak.backup, true, '仍标出它是备选族');
});

test('可用渠道表：没配备选名单时，备选梯队的结果不出现', () => {
    const familyMap = familyMapOf([['agent2api::a', ['agent2api::a']]]);
    const rows = buildAvailabilityRows({
        normal: normalOf({ providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }] }),
        candidates: candidateOf(),
        backups: candidateOf({ providers: [{ provider: 'agent2api::x', model: 'mx', accounts: 1 }] }),
        families: new Set(['agent2api::a']),
        familyMap,
        candidateConfigured: false,
        backupConfigured: false
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'available');
});

test('可用渠道表：池里没有条目的渠道（探测看不到它）归为 noEntry，不留空原因', () => {
    const familyMap = familyMapOf([
        ['agent2api::a', ['agent2api::a']],
        ['agent2api::deveco', ['agent2api::deveco']]
    ]);
    const rows = buildAvailabilityRows({
        normal: normalOf({ providers: [{ provider: 'agent2api::a', model: 'ma', accounts: 1 }] }),
        candidates: candidateOf(),
        families: new Set(['agent2api::a', 'agent2api::deveco']),
        familyMap,
        candidateConfigured: false
    });

    const deveco = rows.find(row => row.family === 'agent2api::deveco');
    assert.equal(deveco.state, 'blocked');
    assert.equal(deveco.reason, 'noEntry', '池里没有条目的渠道原因是「没有可服务条目」');
    assert.equal(deveco.detail, '没有可服务条目');
});

test('梯队汇总：分母按梯队拆开，正常分母不含候选 / 备选族', () => {
    const tiers = new Map([
        ['agent2api::a', TIER_NORMAL],
        ['agent2api::b', TIER_NORMAL],
        ['agent2api::cand', TIER_CANDIDATE],
        ['agent2api::bak', TIER_BACKUP]
    ]);
    const tierOf = (family) => {
        const tier = tiers.get(family);
        if (tier) {
            return tier;
        }
        return TIER_NORMAL;
    };
    const counts = summarizeTiers({
        families: new Set(tiers.keys()),
        tierOf,
        normalAvailable: new Set(['agent2api::a', 'agent2api::cand', 'agent2api::bak']),
        candidateAvailable: new Set(['agent2api::cand']),
        backupAvailable: new Set(['agent2api::bak'])
    });

    assert.equal(counts.normal.total, 2, '正常梯队分母只数正常族');
    assert.equal(counts.normal.available, 1, '候选 / 备选串进正常可用集合也不算正常档');
    assert.equal(counts.candidate.total, 1, '候选梯队有自己的分母');
    assert.equal(counts.candidate.available, 1);
    assert.equal(counts.backup.total, 1, '备选梯队有自己的分母');
    assert.equal(counts.backup.available, 1);
});

test('梯队汇总：名单里有、账号里没有的族不进分母', () => {
    const tierOf = (family) => {
        if (family === 'agent2api::cand') {
            return TIER_CANDIDATE;
        }
        return TIER_NORMAL;
    };
    const counts = summarizeTiers({
        families: new Set(['agent2api::a']),
        tierOf,
        normalAvailable: new Set(['agent2api::a']),
        candidateAvailable: new Set(),
        backupAvailable: new Set()
    });

    assert.equal(counts.normal.total, 1);
    assert.equal(counts.normal.available, 1);
    assert.equal(counts.candidate.total, 0, '有名单但没账号的族不算分母');
});

test('梯队汇总：族键剥掉接入前缀后判档，名单写基名也认插件条目', () => {
    const tierGate = buildChannelTierGate({ candidateProviders: ['zcode'], backupProviders: [] });
    const tierOf = (family) => tierGate.tierOf(rawChannelIdOf(family));
    const counts = summarizeTiers({
        families: new Set(['agent2api::zcode-plugin', 'agent2api::other']),
        tierOf,
        normalAvailable: new Set(['agent2api::other']),
        candidateAvailable: new Set(['agent2api::zcode-plugin']),
        backupAvailable: new Set()
    });

    assert.equal(counts.candidate.total, 1, 'zcode-plugin 归候选梯队（名单写基名）');
    assert.equal(counts.candidate.available, 1);
    assert.equal(counts.normal.total, 1, '正常梯队分母只剩 other');
    assert.equal(counts.normal.available, 1);
});
