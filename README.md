# Agent2API Router

把 OpenAI 兼容客户端接到 Agent2API 网关的**单号路由服务**：同一渠道同一时刻只用一个账号，
按「渠道 → 账号 → 规格 → 模型」选出单号通道，再透传给网关。自带浏览器管理台；
路由策略存 MySQL，惩罚状态存 Redis，网关库只读。

> 适用场景：有多个上游渠道、每个渠道多个账号，但不想让同一渠道的多个号同时处理请求
>（上游风控会把同渠道多号并行当成聚类信号）。
> 它不是 Agent2API 网关的替代品：账号、令牌刷新、插件、签到仍归网关管。

## 特性

- OpenAI 兼容：`GET /v1/models`、`POST /v1/chat/completions`，SSE 直通不缓冲
- 单渠道单活跃号：渠道并发上限、换号锁、冷却 / 退避 / 排队，避免同渠道多号并行
- 选路排序：已绑会话锁渠道优先 → 尝试顺序 → 模型评分 → 实测健康分 → 官方来源 → 换号档 → 处理中 / 最久没服务
- 重启不丢实测：实测健康分与输出窗口落 `server/data/metrics-snapshot.json`，启动恢复后按游标续读；请求 / 换号流水的内存环启动预热当天尾部
- 失败分级：429 / 401 / 403 / 5xx / 慢响应 / 渠道专属错误，分别歇号、歇渠道或换条目
- 能力路由：带图请求只走视觉可用条目；上下文上限按目录 / 人工 / 运行时学习取最小
- 多接入：Agent2API 网关之外还能接 WorkBuddy2API Hub、zcode2api、Magpie、DevEco 等反代，按真实账号选路
- 消耗账本：自己的两层折叠账 + 明细归档，网关清库不缩小账本
- 每日错峰补签：同渠道两个号间隔 10–20 分钟，避免网关批量补签同秒连打触发风控
- 保留积分（已停用）：按渠道配一个区间，每天把网关「余额低于阈值跳过」换成新值写回账号；停用后「还原网关阈值」把账号放回网关自己的缺省，「补回网关缺省余额规则」把被写空的缺省补回来（先预览再写）
- 余额区间限制（迟滞）：按渠道配「攒到上限才放量、一直用到下限再停下攒分」，标记按账号持久化、不跨天清零；来源下拉直接选**网关限制器来源参数** `sourceId`（`account` 总积分即账号总余额，或精确到某个 `window:...` 来源 id，旧 `window` 窗口标签配置继续兼容）。Router 只做本侧选路判定，**绝不定时或保存时改网关限制器**（你在网关设的阈值不会被覆盖）；需要网关阈值一致时手动点「同步 floor 到网关」（只改匹配来源组的 `threshold`、不改 `sourceId`）。**跨接入通用**：WorkBuddy2API Hub 接入的渠道也能配（配置键写复合键 `workbuddy2api::wb` 这类，与 Agent2API 的裸渠道键天然不撞；它没有网关限制器可写，只有 Router 侧选路这一层判定）。有读数就按迟滞照判（不按读数龄期判过期）；读数缺失 / 查询失败判跳过（页面标「读数缺失·跳过 / 查询失败·跳过」），不拿 0 冒充也不清放量标记。攒分停选只是账号门卫，**不放宽换号锁**：换号锁未到期时该渠道等锁不接单、请求走其它渠道，锁到期后才换到已放量的号
- 单号日调用上限（默认关闭）：在「限制器配置」页右上角「单号日上限」弹窗按渠道族设每个号每天最多调用次数（1～100000 次整数），超限只跳过该号到北京时间次日 0 点自动恢复，不写网关限制器、不写冷却锁、不连坐其它号、不放宽换号锁；计数只在真实出站前累加，30 秒批量落盘并按北京时间跨天清零
- 管理台：运行监控（默认首页）、账号余额、模型清单、请求 / 换号流水、每日签到、余额巡检、锁与冷却
- 监控大屏（`/screen.html`）：一屏看今日用量 / 实时链路 / 签到 / 渠道实时，KPI 带含「可用渠道 `X / Y`」

## 架构

```text
客户端（OpenAI SDK / CLI / 任意兼容客户端）
        │ baseURL = http://127.0.0.1:18796
        ▼
Agent2API Router（Node + Fastify，18796）
  ├─ AccessHub：多接入合并成一份统一拓扑（渠道键 = 接入::渠道）
  │    ├─ agent2api 接入：Agent2API 网关（默认 18795）
  │    │    └─ 出站 model = acct-* 单号组
  │    ├─ workbuddy2api 接入：WorkBuddy2API Hub（18791）
  │    │    └─ 出站 = 真实模型 id，按账号定址 /u/<ref>/v1
  │    └─ zcode2api / magpie / deveco 接入
  ├─ 选渠道 → 选活跃号 → 选规格 → 选模型条目
  ├─ 策略：MySQL router_*（唯一真源）
  ├─ 惩罚状态：Redis a2a:router:*（写穿 + 启动恢复）
  ├─ 流水：server/data/*.jsonl（7 天滚动；启动预热当天尾部进内存环）
  ├─ 实测指标快照：server/data/metrics-snapshot.json（启动恢复 + 按游标续读）
  ├─ 消耗账本：MySQL agent2api_usage_daily / _row（两层折叠 + 明细归档）
  └─ 管理台：Vue 3 构建产物，同端口托管
        ▼
各接入上游（Agent2API 网关 / WorkBuddy2API Hub / zcode2api 网关 / Magpie）
        ▼
各渠道上游
```

侧翼：日报管家面板（18787）不转发模型请求，只做「观测 + 配置写回 + 重启入口」。

### 接入层（多反代）

每个上游是一个「接入」，由 `server/src/access/` 下的适配器翻译成统一拓扑。

| 接入 | 形态 | 单号控制 | Router 写操作 |
|---|---|---|---|
| `agent2api` | 多渠道反代网关 | `acct-*` 单号组 | 建 / 改 / 清单号组、池成员、签到、限制器阈值 |
| `zcode2api` | 单渠道反代（ZCode 一家） | 每号一组 + 每组一把专用 key | 建 `a2a-acct-*` 组 / key、把账号 `group_id` 移到该组 |
| `workbuddy2api`（显示名 WorkBuddy2API Hub） | WorkBuddy2API Hub 直连（WorkBuddy 账号池 / CodeArts（华为云）/ 小浣熊（商汤）三条出口，当前开 WorkBuddy 账号池） | 真实账号定址：`/u/<ref>/v1`（WorkBuddy 账号池出口用裸 uid） | 无（零网关写操作）；启用名单跟随 Hub「模型目录」勾选 |
| `magpie` | 本机 Magpie 网关（默认 18794），按 provider 分渠道（当前 `raccoon`） | 请求头 `X-Magpie-Account: <账号 pin>` | 无（只读 Magpie 配置）；账号 / 代理 / 上限 / 模型勾选都在 Magpie 维护 |
| `deveco` | opencode2api 桥 → 华为 DevEco Code | 单伪账号 | 无 |
| `workbuddy` | WorkBuddy 面板池入口 `/wbhub-router` | 伪账号（选号在面板） | 无；**已停用**，配置保留 |

- 统一键：调度状态、流水、锁与冷却按 `接入id::渠道id` 命名；渠道排序表也按复合键收所有接入的渠道。
- 复合键用于调度状态 / Redis / 流水；**知识库（模型评分 / 官方性 / 归类 / 实测健康分）、人工名单、规则表一律用裸渠道 id** —— 复合键写进配置不报错但**静默失效**，还会被失效归类清理删掉。
- 请求流水与换号流水每行带 `accessId`；管理台「请求流水 / 实时状态 / 换号监控」可按接入筛选，非 Agent2API 的行带接入徽标。
- 渠道标签按复合键存取（`GET /api/router/access/channels`）：两家接入有同名渠道时不会串成同一家的标签。
- **各接入独立成账**：Agent2API 读网关 `requests` 折进 `agent2api_usage_daily / _row`；zcode2api 读它自己的 `usage_log` 折进 `zcode2api_usage_daily / _row`（它没有计价，账里不出成本）。`/api/router/ledger*` 用 `?access=zcode2api` 分流，缺省仍是 Agent2API（日报管家面板的转发不带参数，行为不变）。
- **失败分级按接入隔离**：通用 HTTP 分级（429 / 5xx / 超时 / 网络）所有接入一致；渠道专属规则表每条带 `access`（`agent2api` / `zcode2api` / `*` 通配，通配排数组末尾），`matchProviderRule` 先找本接入专属、再找通配；`GET /api/router/locks/rules?access=` 按接入出规则目录。失败时长不按接入拆（全局一份真源），语义差异用规则表里的固定值表达。
- **知识库是公共的**：渠道来源 / 官方性 / 精度档按裸渠道 id 查 `shared/*Meta`，所有接入共用 —— zcode2api 反代的就是智谱官方客户端，它的 `zcode` 渠道照吃知识库的 `zcode` 条目（判定官转）。调度排名、模型评分对所有接入一视同仁；没定价的接入参考价显示「未定价」。
- **总览各看各的**：路由中心默认首页是「运行监控」，一屏三段自上而下：① 今日用量（请求量与分钟走势、Token 与成功率、失败构成）；② 实时链路（会话 → 请求 → 尝试 → 结果，四列同时可见，按 `requestId` 串起一次请求内的多次尝试）；③ 今日签到（进度 / 待签 / 下一轮）。链路下方是常驻诊断带，六块排 3 × 2：渠道热力 / 惩罚与冷却 / 选路决策 / 实测表现 / 渠道成功率（卡头带今日响应时间平均·最快·最慢）/ 换号原因。状态带一行读数含 **可用渠道 `X / Y`（另候选 N）**：此刻能立刻接单的渠道数，与选路共用同一套门卫，掉到 0 转红（下一单必排队）。接入健康与告警并入顶部状态带（告警点开是页内抽屉）。
- **定时任务按接入**：任务行带 `accessId` / `scope` / `key` / `manual`；手动触发认 `key`（`接入id::任务名`）；失败台账带 `access_id`（历史行读数时按 Agent2API 兜底）。路由中心看全部（按接入分块），每家接入另有只看自己的页面。
- **加一个独立反代只做两件事**：① 写一个适配器（照 `server/src/access/contract.js`）并在 `server/src/access/registry.js` 登记一行工厂；② 在 `routing.access.<接入id>` 写 `{ kind, enabled, params }`（kind 缺省 = 接入 id）。内核不改；类型没登记或建失败只记日志、跳过这一家。管理台按 `GET /api/router/access` 的 `list` 动态生成业务块，没专属页面的接入走通用模板；第三类接入的 `params` 一律不出后端（只回 `enabled` + `kind`）。
- **WorkBuddy 走 `workbuddy2api` 直连 hub**（18791）：账号从 hub `/v1/pool-accounts` 读，按真实账号选路（单活跃号、换号锁、冷却、零额度硬闸都归 Router），出站走 hub 定址口 `/u/<ref>/v1`（`wb` 出口用裸 uid，codearts / raccoon 带出口前缀）。模型目录与余额分别读 hub `/v1/models`、`/v1/pool-accounts` 的 `credits`（出口合计 `/v1/balance-summary`）；不进 Router 账本（`usage: false`）。
  **出口代理**由 hub 自己按账号的 `proxySlot` 配，本机九号分成三组：本机直连 3 / 阿里云 `39.97.52.202:3330` 3 / 腾讯云 `49.234.196.207:3330` 3；云端只用阿里云 / 腾讯云两种出口 IP。`/v1/pool-accounts` 只下发代理槽名与 host:port（不带账密），Router 适配器映射到 `meta.proxy` 给账号页「代理」列与 `lockScope=channelEgress` 出口级锁分组；**换号锁 / 通用门卫不变**。
  **积分到期**与**模型级限流**同读 hub 面板口 `GET /accounts?realm=cn`（只读快照、**不打上游**）；面板密码读不到只少这两列，不影响选路。`wb` 渠道的模型启用名单**跟随 hub「模型目录」的勾选**（读 hub `accounts/settings.json` 的 `agent_models` 与目录取交集，≤60 秒自动跟上）；读不到设置文件才回落 Router 的 `params.models`。
  原面板池入口 `workbuddy` 接入（`/wbhub-router`、伪账号 `wbhub-pool`）已停用、配置保留；面板服务继续服务 DSH 的 `/wbhub/v1` 与日报功能。
- **Magpie 接入（只读路由层）**：渠道 = `params.providers` 里的 Magpie provider；账号从 `/v1/magpie/accounts?models=1` 读，出站带 `X-Magpie-Account: <pin>` 锁到所选账号（替代单号组）；模型目录 = `/v1/models` + `plugin-providers.json` 全量，启用跟随 `providers.json.models` 勾选；余额 / 积分到期读 `/v1/magpie/quotas`；用量上限读 `providers.json` 的 `accountCaps` / `accountWindowCaps`（映射成限制器条件组）；代理读 `providers.json` 的 `accountProxies` / `proxy`（映射 `meta.proxy`，页面展示 + 出口锁）。不写 Magpie 配置，不接管签到 / 余额巡检调度。
- 停用一个接入后，它的渠道立即从候选里消失；已经在处理的请求跑完为止。停用的接入也不进顶部菜单（重开走「接入登记」页），已停用的深链仍可打开。
- 对外模型 id 不变（仍是一个统一代理模型），客户端不需要改配置。

一次请求：

1. 客户端把 `baseURL` 指到 18796；`/v1/models` 只下发一个统一代理模型（能力位取池成员交集）。
2. Router 按请求上下文与输出需求选规格档，再按渠道顺位、健康分、官方性、成本、粘性、处理中请求数选渠道，取该渠道当前活跃号。
3. 由对应接入的适配器解析出站目标：Agent2API 改写成 `acct-*` 单号组；其它接入用该账号的真实凭据（专用 key / 请求头 / 账号定址）。两种方式都保证只用一个号。
4. 上游响应原样回传；失败按 429 / 401 / 403 / 5xx 分级冷却、退避、换渠道或换号。
5. 没有可用渠道 → 先进先出排队；超时或队列满 → 429 + `Retry-After`。

## 环境要求

- Node.js 22.5+（需要内置 `node:sqlite`）
- Agent2API 网关（默认 18795）；账号、令牌刷新、插件、签到归它管
- zcode2api 网关（可选，默认 18798 / 控制台 18799）；账号与额度在它自己的 SQLite，Router 只读
- MySQL 5.7+ / 8.x（路由策略唯一真源；首次启动自动建表，库需先存在）
- Redis（可选；不配则惩罚状态只存内存，重启丢失）
- 现代浏览器（管理台）

## 快速开始

```bash
git clone https://github.com/huzhw/agent2api-router.git
cd agent2api-router

# 后端
cd server
npm install
cp config.example.json config.json   # Windows PowerShell 用 Copy-Item
# 编辑 config.json：db / gateway.baseUrl / gateway.apiKeyFile 或 apiKeyEnv
npm start

# 前端（另开终端）
cd ../web
npm install
npm run build
```

浏览器打开 http://127.0.0.1:18796 。

国内网络装依赖可加镜像：`npm install --registry=https://registry.npmmirror.com`。

Windows 用 NSSM 托管示例：

```text
nssm install agent2api-router "<node.exe 路径>" "src\index.js"
nssm set agent2api-router AppDirectory "<仓库>\server"
nssm start agent2api-router
```

服务账号用运行网关的同一用户，确保能读 `~/.agent2api/agent2api.db`。

**生产分发目录（非 git 部署）**：代码仓库、测试与构建在主力机仓库 `F:\idea-workspase-skills\agent2api-router`；生产 Router 部署在笔记本（`192.168.1.3`）`D:\ServerStack\router-app`，由笔记本上的 NSSM 服务 `agent2api-router` 托管（Node 钉 `D:\Users\Administrator\AppData\Local\nvm\v24.14.1\node.exe`）。该目录不是 git 工作副本，不做 `git pull`、不在本目录构建；代码更新统一由主力机仓库通过 `scripts/deploy-laptop.mjs` 按白名单推送。

## 配置

`server/config.json` 从 `server/config.example.json` 复制，已 gitignore：

- `listen`：监听地址与端口，默认 `127.0.0.1:18796`
- `db`：MySQL 连接（`host` / `port` / `user` / `password` / `database`）；库名默认 `daily_panel`
- `gateway.baseUrl`：Agent2API 网关地址，默认 `http://127.0.0.1:18795`
- `gateway.apiKeyFile` / `gateway.apiKeyEnv`：网关 Key 来源；环境变量优先，其次读凭据文件里的 `AGENT2API_API_KEY` 行
- `gateway.dbFile`：网关 SQLite 库，默认 `~/.agent2api/agent2api.db`，只读
- `redis`：`enabled` / `host` / `port` / `password` / `keyPrefix`；Redis 不可用时纯内存照跑
- `auth`：对外鉴权，默认关；开启后 `/v1/*` 与 `/api/router/*` 写接口要求 Bearer token
- `sync`：账号 / 模型 / 插件 / 单号组同步间隔与请求超时
- `ledger` / `archive`：账本同步分钟（默认每小时第 8 分）、归档间隔（默认 10 分钟）、明细保留天数（默认 3）、折叠时刻（默认 04:10）
- `routing`：首次启动灌入 MySQL 的种子参数（并发、换号锁、冷却、排队、估算、汇率 `usdCny` 等）；`routing.access.<接入id>` 登记接入开关与连接参数

路由配置以 MySQL 的 `router_setting` / `router_tier` / `router_model_tier` / `router_meta` / `router_task_fail` 为准；
管理台保存是全量重写 + 版本乐观锁（409）。配置库不可用时降级本地文件，代理照跑，保存返回 503。

**降级会自愈，不用打开页面**：启动连不上库时后台按 10s → 30s → 60s 退避重试，读回库配置后切回真源、
补建库里配了但降级期间没建出来的接入适配器、并补一轮接入同步。降级期间跑的是
`config.json` + 内置默认值 —— 签到开关默认是关的、接入只有默认那两家，所以别指望降级状态下签到会跑。

渠道先后（总览渠道卡 / 账号与余额 / 模型清单 / 日报管家账号页）统一读 `router_channel_order` 的 `sort_no`：
「渠道排序」任务每 30 分钟按消耗账本的历史累计调用数重排并全量重写；账本读不到时沿用上一份，不退回网关短窗口径。

历史渠道 id 归并：同一家上游删了主条目、只剩插件条目（如 `officeace` → `officeace-plugin`）时，
账本 / `request_daily` 的旧行在读数时并到当前存活 id —— 只并「已不存在的 id」，存活渠道永不改归属，
一个历史 id 对得上多个存活渠道（歧义）时放弃归并；渠道排序、总览累计与 Top 提供商因此不会断成两行。

安全默认值：只监听 `127.0.0.1`；`/api/*` 与 `/v1/*` 的所有请求（含 GET）都校验 `Host` 白名单 —— 防 DNS rebinding 把管理读接口当同源读走；写请求再按 `Origin` 同源校验防 CSRF。请求目标先归一成 pathname 再判前缀（绝对形式 `http://host/path`、网络路径形式 `//host/path` 也算，避免非 origin-form 写法绕过鉴权与白名单）。静态页面不受 Host 校验影响；所有响应带 `X-Frame-Options: DENY` 与 `CSP frame-ancestors 'none'`，管理台不能被 iframe 嵌入（防点击劫持借同源请求绕过 CSRF）。
要挂到反向代理域名或用局域网 IP 访问，把域名 / IP 加进 `auth.hosts`；对外暴露时一并开启 `auth`。

## 管理台

导航分三层：**顶部业务菜单 → 左侧单列树（分区 → 页面）→ 内容区**。

- 顶部：路由中心 / 各接入（按 `/api/router/access` 返回的接入清单动态生成，加一个网关不用改前端），切换后左树只显示该业务的菜单；右上角是脱敏开关。
- 路由中心：左栏常显为 核心运行（运行监控 / 实时状态 / 锁与冷却 / 换号监控 / 调度排名）、任务（定时任务 / 任务失败记录）、日志（全局请求流水 / 更新日志）；底部族入口为「模型知识库」（能力补录 / 模型归类 / 排行榜补录 / 规格档位 / 权重来源 / AIHOT模型排行榜 / 价格诊断，**跨所有接入共用**）与「策略与设置」（运行参数 / 同步与维护 / 对外模型 / 路由规则 / 换号规则 / 渠道专属失败 / 渠道客户端 / 接入登记 / 服务设置 / 配置变更历史）。运行监控是默认首页，一屏三段（今日用量 / 实时链路 / 今日签到）+ 一条六格的常驻诊断带，跨接入看实时流量与换号链路，不混任何一家的账；状态带带「可用渠道 X / Y」。
- Agent2API：左栏常显为 核心运行（账号与余额 / 限制器配置 / 余额区间限制）、签到与巡检（每日签到 / 自定义签到 / 余额巡检）；底部族入口为「运行与模型」（运行概览 / 统计 / 模型清单）、「日志与记录」（请求日志 / 签到日志 / 网关变更记录）、「任务与规则」（定时任务 / 自动行为说明 / 渠道失败规则）、「模型池配置」（池模型管理 / 模型网关通道 / 模型池成员 / 渠道族）。保留积分已停用，左栏与「定时任务」页都不展示，`#/reserve` 深链仍可进页面。接入总览不在左栏，页面与 `#agent2api/a2a-home` 深链保留，页面头右上角给入口。限制器配置页展示每个号在网关里的生效条件组（含旧版配置 / 渠道缺省推导）与此刻判定，数据取 Router 已同步的账号清单 + 余额快照，不额外打网关；页面把「网关条件组命中」与「Router 自有闸（区间攒分 / 读数异常、单号日预算、零额度、保留积分线）」分开显示与计数；改网关条件组仍回 Agent2API 网关，Router 自有的「单号日上限」在本页右上角「单号日上限」弹窗配置。
- Zcode2API：左栏为 核心运行（账号池 / 额度明细 / 模型档位 / 模型目录 / 接入参数）、日志（请求日志）、任务（定时任务）、失败（渠道失败规则），无底部族入口。接入总览同上（`#zcode2api/z2a-home` + 页面头入口）。
- 没有专属页面的新接入走通用模板：核心运行（账号与额度 / 余额区间限制）、模型与配置（模型档位 / 模型目录 / 接入参数）、日志（请求日志）、任务（定时任务 / 任务失败记录）、失败（渠道失败规则）（数据来自接入层合并视图；任务失败记录复用 `TaskLogs.vue` 并按 `accessId` 锁死这一家）。调度层的实时状态 / 锁与冷却 / 换号监控 / 调度排名只在路由中心看（页面带接入筛选）。接入总览同样留在页面头入口（`#<接入>/acc-home`）。
- 「接入参数」全站只有一页：先写上游是谁（进程 / 端口 / 入口），再按后端白名单列连接参数；密钥只显示「配没配」，路径与明文不出后端。新接入要显示参数，需在 `server/src/accessPublic.js` 登记上游与白名单。
- 每个接入的左栏**第一项都是账号**（账号与余额 / 账号池 / 账号与额度）—— 进一块接入先看号。模型档位页只读：档位按模型能力自动算（5% 容差），人工指定档位只在 Agent2API 的「池模型管理」页可改。
- **族入口与二级导航卡在内容区里**：子页多的分组收进左栏底部的族入口（路由中心：模型知识库 / 策略与设置；Agent2API：运行与模型 / 日志与记录 / 任务与规则 / 模型池配置；Magpie：模型池配置）带图标和条数、无箭头，点进去直接到这一族的第一个页面；页面头下面是这一族的导航卡片（有子分组的显示分组色点与条数、未分子分组的直接平铺页面项，3 项起出搜索框），只压页面主体、不动页面头。所有族同一套卡片样式。
- 地址栏深链带业务：`#<业务key>/<页面id>`（例：`#workbuddy/acc-models`、`#route/requests`）；旧的单段写法（`#requests`）继续兼容。
- 左下角「仓库入口」与「接入登记」页的「上游仓库」列按接入显示它自己的上游仓库。
- 页面头压成一行：面包屑 · 标题 · 说明并排，说明太长省略号、悬停看全文。
- 左栏左下角：仓库入口（按业务）+ 上游状态（路由中心 / Agent2API 看 Agent2API 网关，各接入看自己的健康读数；读不到写「状态未知」，不冒充在线）。
- ≤1024px 时左树收进抽屉。

总览页渠道卡：每张写「今日 N 次」与「累计 N 次 · M tok」两行。累计取本机消耗账本（已折叠的日/月账 + 今天活水，永久累计），
与总览读数同一个 30 秒缓存一起下发，不新增查询；账本没读到写「—」，不拿 0 冒充。

### 消耗账本与明细归档

网关 `requests` 明细按它自己的保留期滚动（3 天），长期统计靠 Router 自己的两张账：

- **消耗账本**（`server/src/ledger.js`）：每小时第 8 分读网关库日聚合（一天 × 渠道 × 上游模型），
  折进 `agent2api_usage_daily` 两层账（day = 当月 + 上月逐日；month = 更早，永久）；历史日行只增不减，
  网关清库不缩小账本；两个月前的日行压成月行。消耗小账 / 模型分布 / 跨月汇总从这里出。
- **明细归档**（`server/src/requestArchive.js`）：每 10 分钟按 `row_id` 水位把逐条请求的瘦字段搬进
  `agent2api_usage_row`（大 JSON 不搬），每轮回扫最近 30 分钟补在途行；每天 04:10 把超过 3 天的明细
  折进日汇总后删除。请求日志页从这里出。
- 只读网关 SQLite，写只写 `daily_panel` 库自己的三张表；日报管家面板的三个账本接口只读转发 Router。
- 汇率 `routing.usdCny` 在「设置 → 调度参数」改；历史行按同步当时的汇率冻结，改汇率不重算历史。
- 节奏参数在 `server/config.json` 的 `ledger` / `archive` 段（同步分钟 / 归档间隔 / 保留天数 / 折叠时刻），改后重启生效。

账号名默认脱敏（前 2 位 + `•••`），顶栏可切换；截图 / 演示可加 `?mask=1` 强制脱敏。

### 迭代版本与更新提示

- 更新日志的唯一真源是仓库根 `CHANGELOG.md`：`scripts/gen-changelog.mjs` 从 `git log` 生成（按日期分组成版本段，每条提交一行），`cd web && npm run build` 时先跑一次，跟代码一起提交。
- 只改了 `CHANGELOG.md` 自己的记账提交（标题是「刷新更新日志」这类）不收录；同步了别的文件的照收。
- 版本号按时间正序编，每个日期段一个版本；主版本由脚本里的分界常量决定。内容完全由提交记录决定，重跑幂等；Router 只读解析该文件，不写库、不起定时器。
- 段内按「新功能 / 修复 / 其他」分小节：先认提交标题前缀（`feat:` / `fix:` / `docs:` …），没前缀按关键词归类（修复优先）；关键词表在 `scripts/gen-changelog.mjs` 顶部，误判了改表重跑即可。
- 顶栏两种提示分开：页面加载后服务端叠了新版本 → 「有新版本 · 刷新」；上游仓库有新代码 → 「上游有新代码 · 拉取后重启」（「上游有新代码」检测只对 git 克隆部署的工作副本启用；非 git 分发目录自动停用上游 git 检测，不显示该提示）。
- 网关版本：每 30 分钟读一次网关 `GET /api/update/status`（只读网关缓存，不主动出网）；有新版时顶栏提示「网关有新版本」，点击去发布页。
- 更新步骤分两种形态：
  - 自部署（`git clone` 工作副本）：`git pull` → `cd web && npm install && npm run build` → 重启 Router（build 会先重新生成 `CHANGELOG.md`，有变化要随代码一起提交）。
  - 本生产实例（笔记本分发部署目录 `D:\ServerStack\router-app`）：主力机仓库先 `cd server && npm test` 全量测试，前端有改动跑 `cd web && npm run build`；随后 `node scripts/deploy-laptop.mjs --dry-run` 核对差异，后端改动用 `node scripts/deploy-laptop.mjs --restart` 同步白名单并远程重启笔记本服务（硬标准 = 笔记本 18796 监听 PID 变化且笔记本本机 `/healthz` 返回 ok），前端-only 改动用不带重启参数的 `node scripts/deploy-laptop.mjs` 只同步 `web/dist/` 与根 `CHANGELOG.md`。白名单之外的笔记本 `server/config.json`、`server/gateway-api.key`、`server/node_modules/`、`server/data/` 一律不随发版改动；`--restart` 不作用于 `Stopped` 服务，未正式切为生产前笔记本服务保持停止。

## 接口

对外：

- `GET /v1/models`：统一代理模型
- `POST /v1/chat/completions`：OpenAI 兼容，SSE 直通
- `GET /healthz`：健康检查

管理（`/api/router/*`，以只读为主）：

- `GET /api/router/state`：状态快照
- `GET /api/router/monitor`：运行监控读数（今日请求 / 成功率 / token、近 60 分钟与今日按小时桶、换号原因与账号对；30 秒缓存）
- `GET /api/router/overview-router`：接入健康与规模（各接入的渠道 / 账号 / 模型数、处理中 / 暂停 / 锁 + 各读各账的今日调用 + 跨接入渠道概览）
- `GET /api/router/overview-brief`：Agent2API 的总览读数（30 秒缓存；签到 / 消耗 / 报表，页面在 Agent2API「运行概览」）
- `GET/PUT /api/router/config`：配置读写
- `GET /api/router/status` / `metrics` / `locks`：运行状态、指标、锁与冷却
- `GET /api/router/availability`：可用渠道读数（此刻有几条渠道能立刻接单，不排队）。
  对**纯文本小请求**跑一次调度器探测，与真实选路共用同一套门卫（渠道退避 / 处理中上限 /
  外部并发闸 / 条目停用与熔断 / 账号 9 道门 / 单号组就绪）；`available` 与 `total` 均按渠道族去重。
  探测不推进轮换游标、不选活跃号、不写锁；读不到回 `ok:false`，页面写「—」不补 0。
  `rows` 是逐条表（一族一行，大屏「可用渠道」表格用）：`state` 为 `available`（正常梯队能接，
  按调度顺序）/ `candidate`（第二梯队能接，单独一档）/ `backup`（第三梯队能接，单独一档）/
  `blocked`（接不了，带 `reason` 与 `detail`）；`candidates` / `backups` 分别是两档后备的读数
- `GET /api/router/requests` / `switches`：请求流水、换号流水（每行带 `accessId`）
- `GET/PUT /api/router/access`：接入开关与只读观测（健康 / 规模）；`GET /api/router/access/zcode2api`：
  zcode2api 账号池与按模型额度；`GET /api/router/access/zcode2api/brief`：它自己那本账的用量 + 额度；
  `GET /api/router/access/channels`：各接入渠道清单（复合键 + 标签）
- `GET /api/router/makeup/status` / `POST /api/router/makeup/run`：补签状态与手动补签
- `GET /api/router/reserve/status` / `PUT /api/router/reserve/config` / `POST /api/router/reserve/rotate`：
  保留积分状态、保存渠道区间、手动轮换（`force` 重跑今天）
- `GET /api/router/balance-range` / `PUT /api/router/balance-range` / `POST /api/router/balance-range/calibrate` /
  `POST /api/router/balance-range/restore`：
  余额区间限制状态（逐号攒分 / 放量、网关来源下拉候选 `sourceOptions`、网关当前限制器实时快照）、保存渠道区间（严格校验：空值 / 越界 / 同族重复 / `local` 来源直接 400；只改 Router 选路不写网关）、
  手动同步 floor 到网关（用户点按钮这一次才写：逐号串行只改精确匹配来源的余额跳过组 `threshold=floor`，不改 `sourceId`、不猜兜底组，写后回读核对；非手动调用拒绝执行）、还原网关阈值（写前记底稿，只还原仍等于本功能写入值的账号）。
  支持 `?access=<接入id>`（缺省 `agent2api`）：渠道清单与账号行按接入过滤；
  手动同步 / 还原只对 `agent2api` 有效，传别的接入回 409（其它接入没有网关限制器可写）
- `GET /api/router/iterlog` / `version`：更新日志（只读解析仓库根 `CHANGELOG.md`）与当前版本号
- `GET /api/router/update-check`：上游仓库是否有新代码（供 git 克隆部署的实例做更新提示；非 git 分发目录自动停用）
- `GET /api/router/gateway-update`：网关软件版本（读网关自己的更新检查结果，不主动出网）
- `POST /api/router/tasks/run`：手动触发一个定时任务（body `{label}`，与「定时任务」页的行名一致）；
  同一任务正在跑回 409，结果照常记进任务台账
- `GET /api/router/ledger`：消耗小账（今日 / 累计 / 模型分布 / 每渠道累计）；`?access=zcode2api` 读 zcode2api 那本（无计价）。
  每渠道行带 `costCny` / `credit` / `creditCostCny`（`creditCostCny` 只统计 `credit > 0` 那批请求的 AIHOT 花费，与 `credit` 同批配对）
- `GET /api/router/ledger/monthly`：请求汇总（当月逐日 + 往月每月）；同样支持 `?access=`
- `GET /api/router/ledger/requests`：逐条请求明细（分页 + 筛选 + 合计；`fresh=1` 先现搬一轮归档）；同样支持 `?access=`
- `GET /api/router/ledger/stability`：按号聚合近 N 天（默认 3 天，窗口 = 明细归档保留期）的成败与延迟
  （`accounts[]` 与渠道级 `providers[]`，排除测试请求）；日报管家挂件判「余额能否算进可用」用，只读
- `GET /api/router/ledger/status` / `POST /api/router/ledger/sync`：账本与归档状态、手动补一轮
  （body `{sync: 'ledger' | 'archive'}`，正在跑回 409；`access: 'zcode2api'` 走 zcode2api 那本）
- `GET /api/router/model-disable`：Router 自动停用名单 + 正在观察的熔断计数（只读）；
  `POST /api/router/model-disable/restore`（body `{provider, model}`）人工恢复一个条目

完整清单见 `server/src/index.js`。

## 工作原理

内部细则口径在 `docs/dev-spec/`（开发契约，8 分册）；下面是对外可见的行为摘要。

### 选路（五步）

1. **定需求**：上下文按字符数 ÷ 1.5 估算；输出按客户端声明、历史第 95%、64K 封顶取最小，落到第一条「上下文够、输出够」的规格档。带会话 id 的请求另有**会话锁渠道**：同一会话 10 分钟内固定走同一条渠道（每次请求滑动续期），锁位数按渠道并发上限算，满位不再接新会话；撞上忙渠道排队等位、不换渠道；绑定渠道硬不可用或本单失败才释放改绑。
2. **渠道候选**：10 关门禁（档位、停用、条目排除、号可用、并发、换号中、渠道冷却、换号档放行、视觉、上下文），全过才有票。渠道上游是别的号池入口时再过一道外部并发闸：入口处理中请求数已到「留给其它调用方的路数」就不发这次，换下一条渠道，不写冷却。
3. **挑模型排序**：渠道内先挑代表模型（模型评分 → 官方来源 → 档位 / 上下文 / 输出最小 → 池内顺位），再跨渠道按尝试顺序 → 模型评分 → 实测健康分 → 官方来源 → 换号档 → 处理中 → 最久没服务排序。
4. **定号**：活跃号直连优先；渠道没有活跃号才首次激活；活跃号接不了且换号锁空闲才换号（**换号锁优先级最高**：区间停选、日上限、限制器命中等任何原因都不得绕锁；锁期内旧号不可用则该渠道等锁、请求走其它可用渠道）。首次激活 / 换号时按选号策略挑候选号：`expiry`（默认，积分最快到期且还有剩余的号优先；没有到期读数、或读数超过 `creditExpiryFreshSec` 的按游标顺序垫后）或 `cursor`（从轮换游标位置起轮换，想回退去「运行参数 → 选号策略」切）。换号两段式：拿锁 → 换 → 再锁。稳定锁在沿用现有活跃号时续期：剩余锁窗不足 `switchLockRefreshWithinSec`（默认 300 秒）就补到 `switchLockRefreshToSec`（默认 600 秒，从本次请求起算），只补不缩 —— 渠道一直在正常接请求就一直不换号。零额度（余额 / 积分归 0）或网关限制器拦下导致的换号，换号锁至少 1 小时（配置更长时不缩短）。
5. **失败重试**：按上游返回分级歇号 / 歇渠道 / 排除条目，重新选路；最多转发 `proxyAttempts` 次，全失败回 502。
6. **候选渠道（第二梯队）**：`candidateProviders`（默认空 = 不启用）里的渠道族正常选路时**不参与**；正常渠道接不住当前请求（并发满 / 要排队 / 换号锁拿不到 / 没号可换）时，**立刻**改用候选渠道接单，不等队列满、不等排队超时、不等请求失败。候选也接不住才看备选梯队。候选与正常渠道走同一套门禁与换号流程，不是特殊通道。请求流水带 `candidate` 标记。「运行参数 → 候选渠道（第二梯队）」可配（填渠道族键如 `zcode`，写基名也能覆盖 zcode-plugin 这类插件条目），保存即生效。旧配置键 `fallbackProviders` 只做读取兼容。
7. **备选渠道（第三梯队）**：`backupProviders`（默认空 = 不启用）是候选之后的一档：正常与候选渠道都接不住当前请求时，**立刻**改用备选渠道接单，同样不等队列满、不等排队超时、不等请求失败。备选也接不住才排队或 429；备选与正常渠道走同一套门禁与换号流程。请求流水带 `backup` 标记。「运行参数 → 备选渠道（第三梯队）」可配（填法与候选名单同一份）。
8. **梯队内优先级**：候选与备选两份名单**顺序即优先级** —— 靠前的先上场，同一位次再按尝试顺序 → 模型评分 → 实测健康分 → 官方性等原排序键排；正常梯队不在这两份名单里，不受影响。同一渠道写进两份名单时按候选梯队算。

「换号规则与失败」页有完整的五环说明；数字去「运行参数」页改。

### 渠道族

同一家上游被网关拆成多个 provider 条目时（主条目 + 命名亲和的插件条目，如 `raccoon` / `raccoon-plugin`、`trae` / `trae-cn`），Router 自动归成**一族**共享渠道级状态：单活跃号、处理中请求数上限、渠道退避、换号锁、429 升级计数与条目级惩罚都按族生效，避免同一家上游被两个条目同时打。判族按显示名桥接 / 插件包来源 / 名称亲和（`<base>-plugin` / `<base>-cn` 且 `<base>` 是真实渠道）自动判定，另登记显式同上游（当前 `autoclaw-intl` → `autoclaw`），族表随账号同步自动重算，新加插件渠道不用改代码。管理台「模型配置中心 → 渠道族」只读页可核对每族成员与判定依据。渠道知识库（官方性定性、权重来源、模型级例外）同样按族继承主渠道条目。

### 余额区间限制（迟滞）

适合「每天领一点、积分可累计」的渠道：每个号有「攒分中 / 放量中」两个状态。读数达到配置上限 `ceil` 才放量；放量后一直可用，直到回落到下限 `floor` 才取消标记、重新攒分。标记按账号落 `server/data/balance-range.json`，重启与跨天都不清零；攒分中的号在选路时直接跳过（`limitedReason=balanceRange`、`blockedSource=range`），放量中的号照常参与选路。有有效读数即按迟滞判定，不按读数距今天数判过期；读数缺失 / 查询失败判跳过（`blocked: true, unknown: true`），保留原放量标记，不拿 0 冒充。

来源按渠道下拉选择**网关限制器的来源参数**（`sourceId`：存进 `routing.balanceRange.providers.<族>.sourceId`，候选直接来自网关 `/api/accounts/usage/snapshot` 顶层 `quotaSources`，即网关 `rows_for` 那份来源表）：`account` 代表总积分 / 账号主额度（读该来源的 `remaining`，就是总余额），具体 `window:...` 来源 id 精确读对应那一项（不按标签取同名第一片礼包）；排除 `local` 本地用量与 `%` 百分比来源。未配 `sourceId` 的存量旧配置继续按 `window` 标签走原 `pickRangeReading`（优先 `windows`、回退 `quotaSources`，跳过 `aside` / 短周期 / 百分比），行为不变。来源切换会重置该号旧放量标记重新评估。

**与网关限制器完全解耦（不自动覆盖）**：Router 只用上述来源做本侧选路迟滞，**绝不定时或保存时写网关 `limiterGroups`**（无定时器、无保存触发、不在「定时任务」页出现，你手改网关的值永远不会被刷回去）。页面只提供两个手动写入口：「同步 floor 到网关」（只改与所选 `sourceId` 精确匹配的启用中余额跳过组的 `threshold=floor`，整组带回、**不改 `sourceId`、不猜第一个组、不新建组**，找不到对应组只逐号报告跳过；与「保留积分」共用 `limiterWriteLock` 串行，写后回读核对）与「还原网关阈值」（只还原本功能手动写过且未被人工改过的号）；页面「网关当前阈值（只读）」列实时读快照显示网关真实值。每个渠道可写 `note` 备注（≤200 字）。配置在管理台「余额区间限制」页改，保存只改 Router 选路、立即生效。

**跨接入**：接入层的渠道同样吃这套迟滞判定（WorkBuddy2API Hub 等）——配置键 Agent2API 用裸渠道 id、接入层用复合键（`workbuddy2api::wb`），同名渠道各配各的；接入层的读数由适配器造进 `usage.windows`（`credits.remain`/`total` → `Credits` 窗口，来自 `/v1/pool-accounts`，**不需要面板密码**）；网关限制器手动同步 / 还原只对 Agent2API 有效（其它接入没有 `limiterGroups` 可写），页面不显示那两个按钮，接口传非 `agent2api` 的 `access` 直接 409。

### 失败分级

- 429 / 401 / 未识别 403：只歇该号；401 上游凭证失效本单换渠道重试，403 上游繁忙冷却该号并换号重试；网关自身 Key 失效的 401 原样回客户端。**429 的真限流**：上游给了可信恢复时间（`reset_at` / `retry_after_secs`，24 小时信任上限内）就按它冷却、只保 60 秒下限，没给时间才按 `accountCooldownSec` 兜底 + 抖动
- 429 额度耗尽（没积分 / 套餐额度用尽，如 `insufficient_quota`、「积分余额不足」）：**不是风控限流**，只冷却该号，不退避渠道、不加失败换号锁，**不计入 429 升级**；对所有接入生效。402 额度耗尽同口径
- **锁号作用域**（`routing.lockScope`，参数页可改）：默认 `account` = 只锁被拒的那一个号；改成 `channelEgress` 后，**429 真限流**会锁「同渠道 + 同出口」下的全部号 —— 上游风控认的是「同一家上游 + 同一出口 IP + 短时间多个号」，同一出口上的兄弟号一起歇，而同渠道别的出口照常接单。额度耗尽 / 凭证失效 / 特性限制是账号自身状态，仍只锁该号。出口是账号自己的属性，同组成员每次失败落地现算，账号改代理配置立刻跟着变
- **429 升级锁号只认「多号同撞」**：同一个渠道（族）在最近 `rateLimitEscalateWindowSec`（默认 1 小时）内累计撞满 `rateLimitEscalateCount`（默认 3）次、**且涉及至少 `rateLimitEscalateAccounts`（默认 2）个不同账号**，才升级成锁号 + 整渠道退避。单个号反复撞只是它自己被限流。**账号门槛按族内可服务号数收敛**：族内只剩 1 个能接单的号时按 1 个号判。单号渠道另有兜底：同号自己撞满 `rateLimitEscalateSameAccountCount`（默认 6，0 = 关掉）次也升级；`rateLimitEscalateCount` 配 0 = 整条规则关闭
- 403 特性限制（仅支持单轮 / 不支持工具）：不冷却该号，打工具标记（带工具的请求跳过它），本单换渠道重试
- 号 × 模型不可用（如豆包工作 `doubaowork_model_restricted`、Trae 的 `account_model_unavailable`、百度搭子的 `model_access_denied`）：不锁整号、不退避渠道，只排除该「账号 × 模型」组合（默认 6h），同号其他模型照常；本单先在同渠道换号，号穷尽后自然换渠道，错误不回客户端。**按错误码判、不限状态码**
- 5xx / 连不上 / 返回非 JSON：整渠道退避，必然换渠道
- 上游过载（流式首帧就是 `data:{"error":...}` 错误帧，如 DevEco 内置模型服务）：首块到达时客户端还没收到任何字节，Router 在写响应前就把它判成失败 —— 整条渠道短退避、不锁号、不计条目熔断，本单换渠道重试
- 余额归零硬闸：余额读数 ≤ 0 且非无限额度，选路直接跳过该号；读数来源决定新鲜度，超过 10 分钟没刷新成功就放行。页面徽章按来源分三种文案：`zero`（余额归零）/ `threshold`（低于保留线）/ `limiter`（网关限制器拦下）
- 网关 503「所有启用中的账号都被限制器拦下」：不锁号、不退避整条渠道、不排除条目、不加失败换号锁，但换号锁至少 1 小时，本单换渠道重试
- 网关限制器按模型拦下：选路直接跳过这个「账号 × 模型」组合，同号其他模型照常用；不设 TTL，额度回升后下一轮快照自动放行
- 慢响应：锁整渠道，同时换掉当前号
- 渠道专属错误（LobsterAI 40301 / 40302、Loomy 4xx、Trae 传输失败、Tabbit 工具预算、CodeArts 10 MiB 上限 / 内容审核拒答 / 积分耗尽 / 裸 400、raccoon 与 meoo 积分不足、MiniMax Code 1008 与 M 套餐、OfficeAce AppKey 失效 / 未接入 MaaS、ModelScope 无推理 provider 等）：各有一条专属规则，见「渠道专属失败」页
- 400 / 404 未命中渠道规则、客户端断开：不重试、不冷却，原样处理
- 流式中断：客户端已收到内容，换不了渠道；但路由会解析流内 `data:{"error":...}` 帧，命中即按连接层失败记一次（退避该渠道），流水记 `ok:false` 而不是成功 —— 否则渠道会一直以「每次都半截」的形态吃流量

### 条目级熔断与自动停用

一条必挂的模型（上游对它没额度 / 不给用）每次被选中都会走通用罚则「锁号 + 退避整条渠道」，同渠道里能用的其它模型被一起罚下场 —— 渠道等于报废。所以失败落地前先过一道条目级熔断：

- **只认上游明确拒绝**：429 / 额度 / 上游繁忙 / 拒绝访问算；5xx、超时、网络、客户端参数错、凭证类、号 × 模型权限不算（那些换号 / 换渠道就够）。
- **第 1 级（条目熔断）**：同一「渠道 × 模型」在 6 小时内被拒满 3 次、且涉及 ≥ 2 个不同账号 → 只把该条目排除 1 小时：不锁号、不退避渠道、不计 429 升级，到期自动恢复。该渠道没有别的可用条目时不触发（否则整条渠道静默停摆）。
- **第 2 级（自动停用）**：24 小时内熔断 ≥ 3 次且首次熔断距今 ≥ 6 小时（偶发限流不算），或窗口内命中 ≥ 10 次、涉及 ≥ 3 个账号且首末命中跨度 ≥ 2 小时 → 把该「渠道 × 模型」写进 Router 自己的停用名单，调度器不再选它，要人工恢复。
- **只停 Router 自己的选路**：不写网关的模型启停（误判可在管理台一键恢复）。名单落 MySQL `router_model_disable`，恢复入口在「换号规则与失败 → 渠道专属失败」。
- 计数纯内存（重启清零）；阈值与时长在 `shared/failureDurations.js` 的 `ENTRY_FUSE_POLICY`。

### 外部并发闸

渠道上游与别的调用方共用同一份号池 / 额度时（WorkBuddy 这一路：Router 直连 hub，DSH 的 `wbhub-pool` 段仍走面板 `/wbhub/v1`），Router 只看自己的处理中请求数，不知道面板入口已经满了。当前闸目标是 `workbuddy2api` 接入的 `wb` 渠道，读面板「统一网关」总览的在飞数，DSH 忙时 Router 让路。

- **预检**：后台每秒刷新入口处理中请求数，选路时同步读快照；发出去之后仍给入口其它调用方留够路数才放行，否则只跳过这一次、不写冷却（满载是「此刻忙」，冷却会把渠道长时间白摘）。
- **读不到就放行**：没读数、读数过期、返回体缺字段一律放行，不因监控读不到把渠道停掉。
- **被拒退避**：入口回 `503` + `panel_inflight_limit` 时不锁号，整条渠道退避 30 秒，本单换渠道重试；10 分钟内连续被拒满 3 次升到 10 分钟。
- **只读两个字段**：入口读数接口的返回体里带入口的网关密钥，只取处理中请求数与上限，整包不进日志、不外发。

### 能力路由与池维护

- 带图请求只走向视觉可用的条目；带工具的请求只走向工具可用的条目；纯文本 / 不带工具的请求不看这两项。视觉 / 工具能力三来源：网关目录、人工三态（「能力补录」页）、运行时失败学习；运行时失败优先。
- 上下文上限取「目录声明、人工 `contextLimits`、运行时 `ctxcap`」三者最小，超限跳过该条目。
- **自动加模型**：目录里启用、非图片、规格齐全、有思考能力、价格不超上限、渠道有持久可用账号、且不在池里的「渠道 × 模型」，每轮最多加几个（防止上游目录误标 enabled 一次灌爆池）。
- **死成员自动摘除**：池成员在渠道模型清单里查无此模型、或查到了但已停用，都算死成员；连续缺席达到阈值（默认 2 轮 ≈ 6 小时）就自动移出池并清掉它的单号通道。
- **模型启停清理**：网关里「规格缺一项 / 没有思考能力」的模型先移出池再禁用；「输入或输出每百万超价格上限」的只禁池外的，池内不动。
- **账号缺口自动补挂**：池成员账号清单按账号 id 判缺口，连续两轮有缺口才写网关；只追加缺的合格号、不删老号。

### 每日签到

签到全部由 Router 执行，网关自己的两类自动任务由 Router 自动停掉：

- **自动守卫**：每 5 分钟巡检网关签到条目，把主轮（`enabled`）与补签轮（`retryTime`）关掉；整条回读 → 只翻这两个字段 → 回写 → 再读核对，业务字段（`time` / `providers` 等）原样保留。网关界面改回来会在 5 分钟内被再次停掉。
- **签到主轮**：每天 `08:00` 起全天错峰签到，`23:30` 封顶，排不下的号留给次日；每个号不早于平台自带窗口（`providerRows.builtin` / 逐家 `providerTimes`）与滚动窗口 `until`；条目默认 `time` 只是网关主轮起跑时刻，不作渠道下限。
- **复检轮**：读网关原主轮窗口最晚的 `timeEnd` **+ 30 分钟**起，只捡当天还没签上的号；读不到网关窗口就不自动跑，只留手动。
- **晚场轮**：每天 `19:00–22:00` 只补 **Trae**（渠道写死）——Trae 的「暂时拒绝，请稍后手动重试」是风控粘性拒绝（白天连打连拒、晚间放行），被判「要求人工重试」的号当天本来直接弃签，晚场限次补试（每号最多 2 次）给它们翻案；22:00 后绝不上游。
- 三轮都逐号错峰：同渠道两个号随机隔 10–20 分钟（共用同一档参数），跨渠道背靠背。名单取网关签到中心今天未签的号，执行走单号签到接口。
- **签到范围（渠道可排除）**：`checkinMakeup.skipProviders` 里的渠道不参与签到（默认 `zcode-plugin`）——ZCode 只有「每日赠送套餐」一种福利，上游固定回 `no ZCode gift plan to claim`；排除按**渠道族**匹配（写 `zcode` 或 `zcode-plugin` 等效，写 `trae` 会带上 `trae-cn`）。被排除的渠道不进名单、不占进度分母。
- **失败按回执分级**：账号资格 / 未授权 → 当天不再自动试；上游要求「稍后手动重试」/ 限流 → 当天不再自动打；「未见积分入账」→ 按已签收尾不重打；其余才按「重试次数」重试，次数按账号当天累计、换轮次不清零。
- **进度与网关对账**：每轮开跑先拿网关「今天已签」名单核对；网关一个账号都没返回时视为「还没加载完」，整轮不记账、下一分钟重试。
- **手动轮续跑（独立定时任务，30 分钟一次）**：「立即补签」的执行循环在进程内，服务重启 / 异常会打断它；独立任务检查到今天手动轮已开始且未收尾，就按网关未签名单重排剩余号。

### 自定义签到

官方不再自动发放、必须手动点「领取积分」且带阿里云滑块的积分（当前为小浣熊每日积分），由「签到与巡检 → 自定义签到」独立负责，**与每日签到完全分开**（不进自动签到队列、不占进度分母、不共用失败分级与重试次数）：

- **定时与补跑**：定时由 Router 进程内定时器触发（随服务启停，不用 Windows 计划任务），默认主轮 `09:30`（起跑随机错峰 0–10 分钟，号间随机隔 10–20 分钟）、补跑 `18:40`（只补当天未领成的号）；开关与时间可在页面修改（`HH:mm` 严格校验、主轮与补跑不可同刻）。
- **手动触发与自检**：每行可单独「领取此号」或「全部领取」（手动多号串行、号间随机隔 3–5 分钟）；「滑块链路自检」走官方同参数阿里云验证码，拿到 `captcha_param` 即停，**不提交任何领取请求**。若风控评分良好触发免滑块直过，不弹滑块、不耗打码积分即算自检通过；若弹出滑块则由云码识别距离并模拟轨迹拖动。
- **出口与防串号**：每次执行实时读网关该账号的代理绑定（代理池节点账密从只读网关库取），浏览器经本机回环免密中转桥走同一上游出口；绑定代理不可用 / 停用时**跳过该号，绝不回退直连**。4 个号各用独立浏览器目录（`server/data/custom-checkin-profiles/`），优先复用 cookie、失效再用密码登录，登录后必须核对手机号尾号与绑定一致。
- **防重复与返回码**：先读 `daily_point_claim.status`，已领直接记「今日已领」；`1000204` 已领算完成、`1000205` 处理中等 20 秒回查状态与当日 `daily_grant` 账单、`1000206` / `1000207` 重新 `prepare` 重试；单号最多 3 轮、拖动累计 6 次封顶、单号总时长 10 分钟封顶。
- **「账号与余额」页「今日 +N」徽章兼容显示**：只改展示取值顺序、不改 `computeDailyAdded` 算法（`shared/todayAddedBadge.js`）。按「台账当日新增 `added`（>0）→ 台账签到所得 `checkin_credit`（>0）→ 每日签到今日所得（读 `/api/router/makeup/status` 的 `today.items`，限北京当天 `status==='done'`，优先 `credit`、`parseClaimAmount` 文案兜底，覆盖 CodeArts / OfficeAce 等无网关余额采样的已签成号）→ 自定义签到今日积分 `lastResult.credit`（仅限按 `gatewayAccountId` 精确匹配且 `todayDone`、北京当天 `dayKey` 校验通过的小浣熊号）」依次回落；四档都无正数不显示徽章，回落档在悬浮说明注明当前口径（签到所得不等于当日余额总新增）。
- **密钥与状态落点**：云码 token 与手机号密码只写 `server/data/custom-checkin-secrets.json`（部署时锁 NTFS ACL 仅 `SYSTEM` / `Administrators` 可读），页面与接口只回「配没配」且手机号脱敏；配置与最近结果落 `server/data/custom-checkin-state.json`（按北京日期判当天）。浏览器自动化依赖 `playwright-core` 声明在 `optionalDependencies`、动态加载，未安装时只影响本页功能、不影响对话转发与其它签到。浏览器只用 Playwright 官方 Chromium（`channel: 'chromium'`），安装在 `server/data/custom-checkin-browsers`（缺浏览器时用 `PLAYWRIGHT_BROWSERS_PATH` 指向该目录后执行 `node node_modules/playwright-core/cli.js install chromium` 安装）；系统 Edge 在 LocalSystem 服务会话下会因降权重启保护退出（退出码 1002），代码禁止回退系统 Edge。

### 余额巡检

网关自己的自动余额查询按账号 `usageQuery.interval` 到点就查，**同一批添加的号会在同一秒一起到期**（实测六个 AutoClaw 号同秒刷新后被上游判违规封禁）。余额查询改由 Router 按渠道排节拍，并关掉网关自己的自动查询：

- **一套逻辑（每号一个下次时刻）**：每拍挑到期最久的那一个号查掉；页面「活跃号 / 默认轮转」两套卡片是同一份 `nextAt` 按档位分组的视图。
- **活跃号**不排定时器（上次查它之后又有新请求才走短档，「活跃号间隔」默认 60–90 秒、页面可配，查完没有新请求就降回长档）；**其它号**按 15–25 分钟 × 组内轮转号数排下一次。
- **失败退避（不影响对话选路）**：查余额失败不锁号、不退避渠道、不改账号启停；下次查询间隔按「至少 5 分钟起、随连续失败次数翻倍、封顶 60 分钟」退避，退避期间不被新请求提前拉前，查成功一次立即恢复正常档位间隔；连续失败计数随进度落盘，跨天不强制清零（降档也不清），只在查成功时归 0。页面结果列标「成功 / 余额查询失败（不影响对话）/ 连错 N 次退避中」，悬停看原始报错。手动「立即巡检」不等退避时刻，但仍守全局间隔与 20 秒组锁。
- **分组口径**：`egress`（默认）= 渠道族 + 出口代理；`family` = 只按渠道族。20 秒组锁 / 全局 gap / 新号错开三档防同秒。
- **互斥（硬）**：巡检与网关自动查询不能同时开。保存配置时 409 拒绝并给名单；运行期每拍开跑前再核一次，发现被重新打开就自动批量关掉（写后回读核对）后继续。
- 进度落 `server/data/balance-patrol.json`，重启续跑；页面在路由中心「余额巡检」。

## 目录

```text
server/   Node 22 + Fastify 后端
web/      Vue 3 + Naive UI + Vite 管理台
shared/   前后端共用模型元数据 / 渠道元数据 / 失败时长
docs/     dev-spec/ 开发规范分册（内部口径）
```

## 安全

- 仓库不含密码或 Key；`server/config.json`、`server/data/`、`memory-ai/` 已 gitignore。
- 网关 SQLite 库只读，不保存账号凭证。
- 对网关只写：`a2a-acct-*` 单号组（建 / 改 / 清多余）、池组成员名单、单号签到接口、账号余额限制器阈值（只改余额跳过组的 threshold，其余条件组原样带回）、补回网关缺省余额规则（只给「网关缺省本来就含余额跳过」的渠道补一条 `余额 < 1 → 跳过`，其余条件组原样带回）；另由「网关签到自动守卫」整条回写签到条目，只翻 `enabled` / `retryTime` 两个字段。
- 对 zcode2api 只写：建 `a2a-acct-*` 分组、建 `a2a-acct-*` 专用 key、把账号 `group_id` 移到对应分组（带 `expected_group_id` 乐观锁）；不写它的 SQLite、不碰 `status` / `label`、不调用它的账号启停接口。
- 对外暴露前先开 `auth`，按需改监听地址与反代域名。

## 文档

- 开发契约（内部口径）：`docs/dev-spec/00-INDEX.md`
- 换号 / 失败规则：管理台「设置 → 换号规则与失败」
- 签到操作：管理台「运营 → 每日签到」
- 自定义签到（小浣熊手动积分代领）：管理台「签到与巡检 → 自定义签到」

## 相关技能

- [agent-config-sync-check](https://github.com/huzhw/agent-config-sync-check)：八端同步守卫：链接/硬链接/README 同步检查与修复
- [memory-ai-cleanup](https://github.com/huzhw/memory-ai-cleanup)：memory-ai 记录定期清理：删过期流水、摘索引死链、清 tmp 残留
- [git-commit](https://github.com/huzhw/git-commit-skill)：Git 提交规范
- [code-check](https://github.com/huzhw/code-check-skill)：增量代码隐患检查
- [daily-merge-gitlab-excel](https://github.com/huzhw/daily-merge-gitlab-excel-skill)：日报合并（手动兜底，已由日报管家接管，不推荐）
- [daily-record-gitlab-md](https://github.com/huzhw/daily-record-gitlab-md-skill)：日报记录（第一步）
- [daily-report-panel](https://github.com/huzhw/daily-report-panel)：日报管家（关联仓库，非 skill，自动合并/导出/发件）
- [deepseek-harness-plugin-doctor](https://github.com/huzhw/deepseek-harness-plugin-doctor)：DeepSeek Harness 插件与升级体检医生
- [deepseek-harness-settings-curator](https://github.com/huzhw/deepseek-harness-settings-curator)：DeepSeek Harness 模型配置梳理
- [reread-rules](https://github.com/huzhw/reread-rules-skill)：重载 CLAUDE.md / AGENTS.md 规则
- [dev-env-upgrade](https://github.com/huzhw/dev-env-upgrade)：开发环境升级医生：版本体检/最新版查询/安全升级
- [coding-rules](https://github.com/huzhw/coding-rules)：编码规则库（独立仓库，非 skill）
- [prd](https://github.com/huzhw/prd-skill)：PRD 生成器（一句话需求→结构化需求文档）
- [ralph](https://github.com/huzhw/ralph-skill)：PRD 转 prd.json（Ralph 自主执行格式）
- [ssh-transfer](https://github.com/huzhw/ssh-transfer)：服务器传文件走命令行（scp/sftp 流式，字节不进模型上下文）
- [legacy-audit](https://github.com/huzhw/legacy-audit)：屎山体检：八套静态分析工具级联扫多仓，出新增技术债清单
- [agent2api-router](https://github.com/huzhw/agent2api-router)：Agent2API单号路由（关联仓库，非skill，跨渠道选路+账本）
- [dsh-rm-quarantine](https://github.com/huzhw/dsh-rm-quarantine)：DSH递归删除隔离插件（关联仓库，非skill，删了能找回）
- [rcc-industry-gas](https://github.com/huzhw/rcc-industry-gas)：RCC项目工业气体判定：逐行读表写是/否/不确定，口径独立成档
- [zhongxin-digaov5-bot-pipeline](https://github.com/huzhw/zhongxin-digaov5-bot-pipeline)：中信底稿V5专用bot团队流水线：9步17角色卡+记忆制度
- [a2a-anthropic-shim](https://github.com/huzhw/a2a-anthropic-shim)：A2A协议桥（关联仓库，非skill，Anthropic→OpenAI 打通两池）
- [dsh-guard-hooks](https://github.com/huzhw/dsh-guard-hooks)：DSH 守卫钩子（关联仓库，非skill，危险命令拦截/格式化/通知）
- [dsh-auto-open-files](https://github.com/huzhw/dsh-auto-open-files)：DSH 插件（关联仓库，非skill，新会话自动开文件页签）

## License

未指定。如需复用或分发，请先联系作者。

最后修改：2026-12-30
