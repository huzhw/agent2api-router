import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 更新日志：管理台「更新日志」页的数据源。
 *
 * 唯一真源是仓库根的 CHANGELOG.md —— 它由 scripts/gen-changelog.mjs 在构建时从 git 提交记录
 * 自动生成、跟代码一起提交。本模块只读解析它：不写库、不写文件、不起定时器，
 * 所以别的部署实例 clone 下来看到的是同一份更新记录，不依赖本机的 git 基线与 MySQL 表。
 *
 * 文件格式（生成器保证，解析器按这个口径校验）：
 *   ## v2.0 · 2026-12-08
 *   ### 新功能
 *   - 提交标题（短hash）
 *   ### 修复
 *   - 提交标题（短hash）
 *
 * 读法：按文件修改时间缓存，文件被重新生成（构建 / 拉代码）后下一次读自动重载，不用重启服务。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：server/src → server → 仓库根 */
const REPO_ROOT = path.resolve(__dirname, '../..');
/** 更新日志文件：仓库根 CHANGELOG.md */
const CHANGELOG_FILE = path.join(REPO_ROOT, 'CHANGELOG.md');

/** 版本段标题：`## v2.0 · 2026-12-08` */
const SECTION_HEADING = /^##\s+(v\d+\.\d+)\s+·\s+(\d{4}-\d{2}-\d{2})\s*$/;
/** 小节标题：`### 新功能` */
const GROUP_HEADING = /^###\s+(.+?)\s*$/;
/** 条目行：`- 标题（短hash）` */
const ITEM_LINE = /^-\s+(.+)$/;
/** 条目末尾的短 hash（7~40 位十六进制，全角括号） */
const ITEM_HASH = /^(.*?)（([0-9a-f]{7,40})）$/;

/**
 * 解析 CHANGELOG.md。
 *
 * 口径：文档标题（`# `）、生成说明（`>`）、空行都跳过；版本段标题必须是 `## vX.Y · YYYY-MM-DD`；
 * 条目必须落在某个版本段的某个小节里。认不出的行不静默吞掉，记成 errors 带回页面，由页面指明第几行。
 *
 * @param {string} text 文件内容
 * @returns {{sections: {version: string, date: string, groups: {name: string, items: {text: string, hash: string}[]}[], count: number}[], errors: {line: number, message: string}[]}}
 */
export function parseChangelog(text) {
    const sections = [];
    const errors = [];
    let current = null;
    let currentGroup = null;
    const lines = String(text ?? '').split(/\r?\n/);

    for (let index = 0; index < lines.length; index += 1) {
        const lineNo = index + 1;
        const line = lines[index].trim();
        if (!line) {
            continue;
        }
        // 文档标题与生成说明：不是版本内容
        if (line.startsWith('# ') || line.startsWith('>')) {
            continue;
        }

        const heading = line.match(SECTION_HEADING);
        if (heading) {
            current = { version: heading[1], date: heading[2], groups: [], count: 0 };
            currentGroup = null;
            sections.push(current);
            continue;
        }
        const group = line.match(GROUP_HEADING);
        if (group) {
            if (current === null) {
                errors.push({ line: lineNo, message: '小节出现在任何版本段之前' });
                continue;
            }
            currentGroup = { name: group[1], items: [] };
            current.groups.push(currentGroup);
            continue;
        }
        if (line.startsWith('##')) {
            errors.push({ line: lineNo, message: '版本段标题应为 `## vX.Y · YYYY-MM-DD`' });
            current = null;
            currentGroup = null;
            continue;
        }

        const item = line.match(ITEM_LINE);
        if (item) {
            if (current === null) {
                errors.push({ line: lineNo, message: '条目出现在任何版本段之前' });
                continue;
            }
            if (currentGroup === null) {
                errors.push({ line: lineNo, message: '条目出现在任何小节之前（应先写 `### 新功能` / `### 修复` / `### 其他`）' });
                continue;
            }
            const body = item[1].trim();
            const withHash = body.match(ITEM_HASH);
            if (withHash) {
                currentGroup.items.push({ text: withHash[1].trim(), hash: withHash[2] });
            } else {
                // 手写条目没带 hash 也收下，页面只是不显示来源提交
                currentGroup.items.push({ text: body, hash: '' });
            }
            current.count += 1;
            continue;
        }

        errors.push({ line: lineNo, message: '认不出的内容（应为版本段标题、小节标题或 `- 条目`）' });
    }

    return { sections, errors };
}

/**
 * 创建更新日志模块（只读）。
 *
 * @param {object} [options]
 * @param {(scope: string, message: string) => void} [options.logLine] 日志函数
 */
export function createIterLog({ logLine = () => {} } = {}) {
    /** 解析缓存：按文件修改时间判断要不要重读；文件缺失时 missing=true */
    let cache = { mtimeMs: -1, missing: true, parsed: { sections: [], errors: [] } };

    /** 读文件（必要时重解析）并返回缓存。文件缺失 / 读失败都不抛，交给页面提示。 */
    function read() {
        let stat = null;
        try {
            stat = fs.statSync(CHANGELOG_FILE);
        } catch {
            // 还没跑过构建（文件没生成）或仓库不完整：按空处理
            if (!cache.missing) {
                cache = { mtimeMs: -1, missing: true, parsed: { sections: [], errors: [] } };
            }
            return cache;
        }
        if (!cache.missing && stat.mtimeMs === cache.mtimeMs) {
            return cache;
        }
        let text = '';
        try {
            text = fs.readFileSync(CHANGELOG_FILE, 'utf8');
        } catch {
            // 读失败（权限 / 被占用）：沿用上一份内容，不把页面清空
            return cache;
        }
        cache = { mtimeMs: stat.mtimeMs, missing: false, parsed: parseChangelog(text) };
        return cache;
    }

    /** 当前版本号（最新一段的版本号）；没有内容返回空串。healthz / 侧栏 / 顶栏都读它。 */
    function latest() {
        const state = read();
        const first = state.parsed.sections[0];
        if (!first) {
            return '';
        }
        return first.version;
    }

    /** 版本清单：最新在前，每段带日期、小节（名称 + 条目）与条目总数。 */
    function list() {
        const state = read();
        return state.parsed.sections.map(section => ({
            version: section.version,
            date: section.date,
            groups: section.groups,
            count: section.count
        }));
    }

    /** 要给页面看的问题清单：文件缺失或格式跑偏（带行号）。没有问题返回空数组。 */
    function problems() {
        const state = read();
        if (state.missing) {
            return [{ line: 0, message: '仓库根没有 CHANGELOG.md：在 web 目录跑一次 npm run build 即可生成' }];
        }
        return state.parsed.errors;
    }

    /** 启动时读一次并记日志（只记一条，后续重载不刷日志）。 */
    function init() {
        const version = latest();
        const state = read();
        if (state.missing) {
            logLine('iter', '更新日志未载入：仓库根没有 CHANGELOG.md（跑一次 npm run build 生成）');
            return version;
        }
        logLine('iter', `更新日志已载入，当前版本 ${version || '（空）'}，共 ${state.parsed.sections.length} 个版本`);
        return version;
    }

    return { init, list, latest, problems };
}
