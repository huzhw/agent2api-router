import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 生成仓库根的 CHANGELOG.md：把 git 提交记录按日期分组、编版本号、按「新功能 / 修复 / 其他」
 * 分小节，全量重写。
 *
 * 做法：
 * - 唯一输入是 `git log`，不读任何本机状态（不依赖基线文件、不依赖数据库），所以谁 clone 下来
 *   跑一次都是同一份内容 —— 幂等，重跑不会叠出重复条目；
 * - 内容完全由提交记录决定：改过提交标题（rebase / amend）后重跑，整份跟着变，不会留旧条目；
 * - **记账提交不收录**：只改了 `CHANGELOG.md` 自己的提交（标题多为「刷新更新日志」这类）不进日志，
 *   否则日志里全是「把日志刷新了一遍」，还会因标题重名叠出重复条目；
 * - 每个日期段一个版本号，编号按时间正序（老的号小）；主版本按 MAJOR_EPOCHS 分界；
 * - 段内按小节拆开：先认 Conventional Commits 前缀，没前缀按标题关键词归类（修复优先）；
 * - 内容没变就不写文件，避免每次构建都把工作区弄脏；
 * - git 不可用或仓库没有提交时只提示、不报错退出，不让前端构建跟着挂。
 *
 * 用法：`node scripts/gen-changelog.mjs`；`cd web && npm run build` 会先自动跑一次。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：scripts → 仓库根 */
const REPO_ROOT = path.resolve(__dirname, '..');
/** 输出文件：仓库根 CHANGELOG.md（跟代码一起提交，给别的部署实例看） */
const OUTPUT_FILE = path.join(REPO_ROOT, 'CHANGELOG.md');

/** 记录分隔符 / 字段分隔符：用控制字符，提交标题里出现换行或竖线也不会串行 */
const RECORD_SEP = '\u001e';
const FIELD_SEP = '\u001f';

/**
 * 主版本分界：这一天（含）起的提交归该主版本，之前的历史归 v1。
 * 以后要开 v3 只在这里加一条，不用改别处。
 */
const MAJOR_EPOCHS = [
    { from: '2026-12-08', major: 2 }
];

/** 段内小节的输出顺序：按这个顺序写，空的小节不出现 */
const GROUPS = ['新功能', '修复', '其他'];

/** Conventional Commits 前缀 → 小节 */
const PREFIX_GROUPS = {
    feat: '新功能',
    fix: '修复',
    docs: '其他',
    refactor: '其他',
    perf: '其他',
    chore: '其他',
    test: '其他',
    build: '其他',
    ci: '其他',
    style: '其他'
};

/** 关键词兜底：命中任一词就归这一类。修复优先 —— 混合标题（如「补 X 规则，止住 Y」）按修复算 */
const FIX_KEYWORDS = ['修复', '修正', '修补', '修掉', '修好', '止住', '解决', '兼容', '修'];
/** 新功能只认明确的词：单字「加」会把「加宽列」这类界面调整也算进来，所以不收 */
const FEATURE_KEYWORDS = ['新增', '添加', '补充', '实现', '支持', '引入', '上线'];

/** 带前缀的提交标题：`feat(api)!: 标题` / `fix：标题` */
const PREFIX_PATTERN = /^(feat|fix|docs|refactor|perf|chore|test|build|ci|style)(\([^)]*\))?!?\s*[:：]\s*(.+)$/i;

/** 文件头：说明这份文件是自动生成的、怎么重新生成、怎么归类、不收录什么 */
const HEADER_LINES = [
    '# 更新日志',
    '',
    '> 本文件由 `scripts/gen-changelog.mjs` 从 git 提交记录自动生成，请勿手改。',
    '> 重新生成：`cd web && npm run build`（构建前自动跑一次），或 `node scripts/gen-changelog.mjs`。',
    '> 只改了 `CHANGELOG.md` 自己的记账提交（刷新更新日志这类）不收录。',
    '> 段内按「新功能 / 修复 / 其他」分小节：先认提交标题前缀（`feat:` / `fix:` / `docs:` …），',
    '> 没前缀按标题关键词归类（修复优先）；关键词表在 `scripts/gen-changelog.mjs` 顶部。',
    ''
];

/**
 * 判断一条提交归哪个小节，并给出要显示的标题。
 *
 * @param {string} subject 提交标题
 * @returns {{group: string, text: string}} 小节名 + 显示用标题（带前缀的会去掉前缀）
 */
export function classifyCommit(subject) {
    const title = String(subject ?? '').trim();
    const prefixed = title.match(PREFIX_PATTERN);
    if (prefixed) {
        const group = PREFIX_GROUPS[prefixed[1].toLowerCase()];
        if (group) {
            return { group, text: prefixed[3].trim() };
        }
    }
    for (const word of FIX_KEYWORDS) {
        if (title.includes(word)) {
            return { group: '修复', text: title };
        }
    }
    for (const word of FEATURE_KEYWORDS) {
        if (title.includes(word)) {
            return { group: '新功能', text: title };
        }
    }
    return { group: '其他', text: title };
}

/**
 * 读提交记录：每条带改动文件清单（`--name-only` 跟在记录后面逐行列出），
 * 只改了 `CHANGELOG.md` 自己的记账提交直接剔掉。
 *
 * @returns {{date: string, hash: string, subject: string, files: string[]}[]} 按时间新→旧
 */
export function readCommits() {
    const raw = execFileSync('git', [
        'log',
        '--no-merges',
        '--no-renames',
        '--name-only',
        '--date=format:%Y-%m-%d',
        `--pretty=format:${RECORD_SEP}%cd${FIELD_SEP}%h${FIELD_SEP}%s`
    ], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
    });

    const commits = [];
    for (const record of String(raw ?? '').split(RECORD_SEP)) {
        if (!record.trim()) {
            continue;
        }
        const [firstLine, ...rest] = record.split('\n');
        const [date, hash, subject] = firstLine.split(FIELD_SEP);
        const title = String(subject ?? '').trim();
        if (!date || !hash || !title) {
            continue;
        }
        const files = rest.map(line => line.trim()).filter(Boolean);
        commits.push({ date: date.trim(), hash: hash.trim(), subject: title, files });
    }
    return commits.filter(commit => !isBookkeepingCommit(commit.files));
}

/**
 * 是不是「更新日志记账提交」：改动文件只有 `CHANGELOG.md` 一个（前后端生成脚本刷新的日志）。
 * 这种提交不算产品变更，不收进更新日志；同时改了别的文件的（文档同步带刷新日志）照常收录。
 *
 * @param {string[]} files 该提交改动的文件清单
 * @returns {boolean} true = 只改了 CHANGELOG.md，应剔除
 */
export function isBookkeepingCommit(files) {
    if (!Array.isArray(files) || files.length === 0) {
        return false;
    }
    return files.length === 1 && files[0] === 'CHANGELOG.md';
}

/**
 * 按日期分组，日期段新→旧、段内提交新→旧（git log 本身就是新→旧，顺序不用再排）。
 *
 * @param {{date: string, hash: string, subject: string}[]} commits
 * @returns {{date: string, items: {hash: string, group: string, text: string}[]}[]}
 */
function groupByDate(commits) {
    const sections = [];
    let current = null;
    for (const commit of commits) {
        if (current === null || current.date !== commit.date) {
            current = { date: commit.date, items: [] };
            sections.push(current);
        }
        const { group, text } = classifyCommit(commit.subject);
        current.items.push({ hash: commit.hash, group, text });
    }
    return sections;
}

/**
 * 这个日期归哪个主版本：命中的分界里取最后一个，没命中就是 v1。
 *
 * @param {string} date 提交日期 YYYY-MM-DD
 * @returns {number} 主版本号
 */
function majorOf(date) {
    let major = 1;
    for (const epoch of MAJOR_EPOCHS) {
        if (date >= epoch.from) {
            major = epoch.major;
        }
    }
    return major;
}

/**
 * 给日期段编版本号：按时间正序（老的号小）每个主版本各自从 0 递增。
 * 纯函数式地由日期段顺序决定，所以重跑结果不变（幂等）。
 *
 * @param {{date: string, items: {hash: string, group: string, text: string}[]}[]} sections 日期段新→旧
 * @returns {{version: string, date: string, items: {hash: string, group: string, text: string}[]}[]} 新→旧
 */
export function numberSections(sections) {
    const minors = new Map();
    const numbered = [];
    for (let index = sections.length - 1; index >= 0; index -= 1) {
        const section = sections[index];
        const major = majorOf(section.date);
        const minor = minors.get(major) ?? 0;
        minors.set(major, minor + 1);
        numbered.push({ version: `v${major}.${minor}`, date: section.date, items: section.items });
    }
    return numbered.reverse();
}

/**
 * 拼文件内容：版本段标题 → 小节标题 → 每条提交一行（标题后带短 hash，方便回溯）。
 *
 * @param {{version: string, date: string, items: {hash: string, group: string, text: string}[]}[]} sections
 * @returns {string}
 */
function render(sections) {
    const lines = [...HEADER_LINES];
    for (const section of sections) {
        lines.push(`## ${section.version} · ${section.date}`);
        lines.push('');
        for (const group of GROUPS) {
            const items = section.items.filter(item => item.group === group);
            if (items.length === 0) {
                continue;
            }
            lines.push(`### ${group}`);
            lines.push('');
            for (const item of items) {
                lines.push(`- ${item.text}（${item.hash}）`);
            }
            lines.push('');
        }
    }
    return lines.join('\n');
}

/** 读现有文件内容；不存在返回 null。CRLF 统一成 LF 再比，免得检出换行差异被当成「有改动」。 */
function readExisting() {
    try {
        return fs.readFileSync(OUTPUT_FILE, 'utf8').replace(/\r\n/g, '\n');
    } catch {
        return null;
    }
}

function main() {
    let commits = [];
    try {
        commits = readCommits();
    } catch (error) {
        const message = String(error?.message ?? error).split('\n')[0];
        console.warn(`[changelog] 读不到 git 提交记录，跳过生成（CHANGELOG.md 保持原样）：${message}`);
        return;
    }
    if (commits.length === 0) {
        console.warn('[changelog] 仓库还没有提交，跳过生成（CHANGELOG.md 保持原样）');
        return;
    }

    const sections = numberSections(groupByDate(commits));
    const content = render(sections);
    const existing = readExisting();
    if (existing === content) {
        console.log(`[changelog] CHANGELOG.md 已是最新（最新 ${sections[0].version}，${sections.length} 个版本 / ${commits.length} 条提交）`);
        return;
    }
    fs.writeFileSync(OUTPUT_FILE, content, 'utf8');
    console.log(`[changelog] CHANGELOG.md 已更新（最新 ${sections[0].version}，${sections.length} 个版本 / ${commits.length} 条提交），记得随代码一起提交`);
}

/** 直接执行时才生成；被测试 import 时只导出纯函数，不碰文件。 */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
