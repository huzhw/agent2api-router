import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 配置装载与运行时工具。
 *
 * 启动引导配置（监听、网关、数据库连接）来自 server/config.json（可选，gitignore）
 * 与内置默认值；路由策略配置以 MySQL 为唯一真源（见 routingStore.js）。
 * 网关 Key 只从 DSH 凭据文件或环境变量读取，不写入本服务的任何文件。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 后端根目录（server/） */
export const ROOT_DIR = path.resolve(__dirname, '..');

/** 运行数据目录：日志等（gitignore） */
export const DATA_DIR = path.join(ROOT_DIR, 'data');

const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');

export const DEFAULTS = {
    listen: {
        host: '127.0.0.1',
        port: 18796
    },
    db: {
        host: '127.0.0.1',
        port: 13306,
        user: 'root',
        password: '',
        database: 'daily_panel'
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
        /** 每渠道累计调用数（网关 requests 表聚合）：渠道排序用，30 分钟一轮 */
        callCountsIntervalSec: 1800,
        requestTimeoutMs: 15000
    },
    routing: {
        maxInFlightPerChannel: 2,
        switchLockSec: 20,
        accountCooldownSec: 300,
        accountHardBlockSec: 1800,
        channelBackoffSec: 10,
        /** 慢请求判定：发出到首块数据（流式）/ 完整响应（非流式）超过这个秒数算慢，中断并换渠道 */
        slowFirstByteSec: 60,
        /** 慢渠道退避秒数：被判慢的渠道锁这么久，后续请求不再选它 */
        slowChannelBackoffSec: 120,
        /** 慢账号冷却秒数：被判慢时当前号也冷却，换个号再试 */
        slowAccountCooldownSec: 300,
        proxyAttempts: 3,
        queueTimeoutSec: 45,
        overflowPolicy: 'queue',
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
        tierUpgradeContext: 200000,
        groupApplyDelayMs: 60,
        modelTiers: {},
        /**
         * 模型能力分（键 = 归一化模型 id / 知识库条目键 / 家族前缀，值 0–100）：调度器能力层排序用。
         * 默认分依据知识库参数规模 + 世代 + 已采到的基准分给的初始值，模型能力页可随时改。
         */
        modelCapability: {
            'ds-v41f-1017': 95,
            'ds-v41f': 93,
            'mm-m31f': 88,
            'glm-53-flash': 82
        },
        /**
         * 模型归类映射（键 / 值都是归一化模型 id）：架构师手配「渠道上的模型归到哪一行」，
         * 优先于内置知识库的猜测。值填知识库条目键 = 并入那行；填任意其他 id（含自己）= 独立成行。
         * 调度器能力分与前端归族 / 精度判定共用 shared/modelMeta.js 的 resolveModelGroup 一个口径。
         */
        modelAliases: {},
        tiers: [
            { id: 't1', label: '小请求', context: 300000, output: 30000, enter: '新会话；上下文不超过 30 万 token，输出不超过 3 万' },
            { id: 't2', label: '长文小输出', context: 1000000, output: 30000, enter: '上下文超过 30 万 token，输出不超过 3 万' },
            { id: 't3', label: '标准', context: 1000000, output: 60000, enter: '输出 3 万–6 万' },
            { id: 't4', label: '中等输出', context: 1000000, output: 100000, enter: '输出 6 万–10 万' },
            { id: 't5', label: '大输出', context: 1000000, output: 200000, enter: '输出 10 万–20 万' },
            { id: 't6', label: '超大输出', context: 1000000, output: 300000, enter: '输出 20 万–30 万' }
        ]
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