import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 配置装载与运行时工具。
 *
 * 配置优先级：server/config.json（可选，gitignore） > 内置默认值。
 * 网关 Key 只从 DSH 凭据文件或环境变量读取，不写入本服务的任何文件。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 后端根目录（server/） */
export const ROOT_DIR = path.resolve(__dirname, '..');

/** 运行数据目录：日志等（gitignore） */
export const DATA_DIR = path.join(ROOT_DIR, 'data');

const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');

const DEFAULTS = {
    listen: {
        host: '127.0.0.1',
        port: 18796
    },
    gateway: {
        baseUrl: 'http://127.0.0.1:18795',
        apiKeyFile: '~/.dsh/.credentials.yaml',
        apiKeyEnv: 'AGENT2API_API_KEY',
        dbFile: '~/.agent2api/agent2api.db'
    },
    sync: {
        accountsIntervalSec: 15,
        usageIntervalSec: 60,
        connectionsIntervalSec: 15,
        iconsIntervalSec: 1800,
        modelsIntervalSec: 10800,
        pluginsIntervalSec: 300,
        groupsIntervalSec: 30,
        publicModelsIntervalSec: 300,
        requestTimeoutMs: 15000
    },
    routing: {
        maxInFlightPerChannel: 2,
        switchLockSec: 20,
        accountCooldownSec: 300,
        accountHardBlockSec: 1800,
        channelBackoffSec: 10,
        proxyAttempts: 3,
        queueTimeoutSec: 45,
        overflowPolicy: 'queue',
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
        tierUpgradeContext: 200000,
        groupApplyDelayMs: 60
    }
};

/**
 * 展开 ~ 为用户主目录（Windows 用 USERPROFILE，类 Unix 用 HOME）。
 */
export function expandHome(input) {
    if (typeof input !== 'string' || input.length === 0) {
        return input;
    }
    if (input === '~' || input.startsWith('~/') || input.startsWith('~\\')) {
        const home = process.env.USERPROFILE || process.env.HOME || '';
        return path.join(home, input.slice(2));
    }
    return input;
}

/**
 * 深合并：对象逐键合并，数组与原始值直接覆盖。
 */
function deepMerge(base, extra) {
    const result = { ...base };
    for (const [key, value] of Object.entries(extra ?? {})) {
        const baseValue = base[key];
        const bothObjects = value && typeof value === 'object' && !Array.isArray(value)
            && baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue);
        if (bothObjects) {
            result[key] = deepMerge(baseValue, value);
        } else {
            result[key] = value;
        }
    }
    return result;
}

/**
 * 装载配置：config.json 存在则与默认值深合并。
 */
export function loadConfig() {
    let userConfig = {};
    if (fs.existsSync(CONFIG_FILE)) {
        userConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
    return deepMerge(DEFAULTS, userConfig);
}

/**
 * 确保运行数据目录存在。
 */
export function ensureDataDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * 追加一行日志到 data/router.log，同时打印到控制台。
 */
export function logLine(scope, message) {
    ensureDataDir();
    const line = `${new Date().toISOString()} [${scope}] ${message}`;
    fs.appendFileSync(path.join(DATA_DIR, 'router.log'), `${line}\n`);
    console.log(line);
}

/**
 * 读取网关 Key：环境变量优先，其次解析凭据文件里的 AGENT2API_API_KEY 行。
 */
export function readGatewayKey(config) {
    const envName = config.gateway.apiKeyEnv;
    if (process.env[envName]) {
        return process.env[envName].trim();
    }
    const keyFile = expandHome(config.gateway.apiKeyFile);
    const text = fs.readFileSync(keyFile, 'utf8');
    const pattern = new RegExp(`^\\s*${envName}\\s*:\\s*(.+?)\\s*$`);
    for (const line of text.split(/\r?\n/)) {
        const match = line.match(pattern);
        if (match) {
            return match[1].replace(/^["']|["']$/g, '').trim();
        }
    }
    throw new Error(`凭据文件里没有 ${envName}`);
}