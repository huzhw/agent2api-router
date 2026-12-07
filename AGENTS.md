# Agent2API Router — 项目规则（链路 / 工具 / 重启 / 红线）

> 定位：本机单号路由，夹在 OpenAI 兼容客户端与 Agent2API 网关之间，决定「这次请求走哪个渠道、用哪个账号」。
> 根：`F:\idea-workspase-skills\agent2api-router\`（独立 git 仓库，`origin/master`）
>
> 细则真源：`README.md`（对外行为与红线）、
> `memory-ai/`（踩坑与验证记录，索引进 `memory-ai/MEMORY.md`）。本文件只写链路、工具、重启手册与禁令，不抄第二份。

## 一、链路

### 1.1 总图

```
DSH / ZCode / 其他 OpenAI 兼容客户端
        │  baseURL 只认 http://127.0.0.1:18796
        │  GET /v1/models · POST /v1/chat/completions（SSE 直通）
        ▼
agent2api-router（本项目｜NSSM 服务 agent2api-router｜Node + Fastify｜18796）
  ├─ 选渠道 → 选活跃号 → 选规格档 → 选模型条目
  ├─ 池组（a2a-*）只读当候选名单；对网关只写 a2a-acct-* 单号组
  ├─ 策略：MySQL daily_panel.router_*（唯一真源）
  ├─ 惩罚状态：Redis a2a:router:*（写穿 + 启动恢复）
  ├─ 流水：server/data/*.jsonl（7 天滚动）
  └─ 管理台：Vue 3 构建产物同端口托管（浏览器开 http://127.0.0.1:18796）
        │  Bearer <AGENT2API_API_KEY>，model = acct-*
        ▼
Agent2API 网关（C:\Program Files\Agent2API\agent2api.exe --autostart｜18795）
  ├─ 账号 / 令牌刷新 / 插件 / 签到归它自己管
  └─ 数据：~/.agent2api/agent2api.db（SQLite，全局只读）
        ▼
各渠道上游（provider）
```

侧翼：日报管家面板（18787）不转发模型请求，只做「观测 + 配置写回 + 重启入口」；账本相关三个读接口改为只读转发 Router。
总览页「今日领取 / 今日消耗」里：领取读网关库 `checkin_records`（网关签到 + 路由补签），消耗读网关 `requests`；
三张报表卡（Top 提供商 / Top 账号 / 模型用量）读网关 `request_daily`（全部有账以来，按 token 排名与占比）；
缓存命中率卡（近 10 分钟 / 1 小时 / 24 小时）读网关 `requests` 明细表，**近 7 天窗口读 Router 自己的 `agent2api_usage_daily` 日汇总**
（网关明细按它自己的保留期滚动，2026-12-03 起 3 天，7 天在那边凑不齐；只读）；
消耗小账的累计经 Router 的 `ledger.js`：两层折叠账（`agent2api_usage_daily`）+ 今天网关库活水，
写（同步 / 月折叠）与读（`GET /api/router/ledger`）都在 Router，面板只做只读转发。

### 1.2 一次请求的路径

1. 客户端把 `baseURL` 指到 18796；`/v1/models` 只下发一个统一代理模型（id `Agent2API-dp4.1flash+glm5.3flash+m3.1flash-pool`，能力位取池成员交集）。
2. Router 按请求上下文与输出需求选规格档，再按「渠道顺位 → 实测健康分 → 官方性 →〔成本〕→ 粘性 → 在飞 → 最久没服务」选渠道，取该渠道当前活跃号。渠道上游是别的号池入口时先过外部并发闸（见 1.8），闸拦下就跳过这条渠道、换下一条。
3. 把请求改写成该（渠道, 模型, 账号）的单号组 `acct-*` 转发网关；组内只有一个号，网关不再自己挑号。
4. 上游响应原样回传（SSE 不缓冲）；失败按 429 / 401 / 403 / 5xx 分级冷却、退避、换渠道或换号。
5. 没有可用渠道 → 先进先出排队；排队超时或队列满 → 429 并带 `Retry-After`。

### 1.3 角色分工

| 角色 | 职责 | 落点 | 端口 | 启动 / 维护 |
|---|---|---|---|---|
| 客户端 | 调模型 | DSH 配置 `~/.dsh/profiles/web/cordis.patch.yml` | — | 人 |
| Router | 跨渠道选号、单活跃号、排队、实测健康分、成本比价、**消耗账本 / 明细归档**、管理台 | 本仓库 | 18796 | NSSM `agent2api-router` |
| 网关 | 账号聚合、令牌刷新、插件、签到 | `C:\Program Files\Agent2API` | 18795 | HKCU Run `agent2api.exe --autostart` |
| 日报面板 | 只读网关库出页面、只读转发 Router 账本、模型勾选写回 DSH、重启 Router | `F:\idea-workspase-skills\daily-report-panel` | 18787 | NSSM `daily-report-panel` |
| MySQL | 路由配置真源 + 消耗账本 / 明细归档 + 面板自己的表 | `127.0.0.1:13306`，库 `daily_panel` | 13306 | 独立服务 |
| Redis | 惩罚状态持久化 | `127.0.0.1:6379`，前缀 `a2a:router:` | 6379 | 共享实例 |

### 1.4 每日签到（Router 全接管）

网关自己的自动签到有两类，都会触发风控：主轮按条目窗口给每个号随机排时刻（滚动窗口账号会被同秒连打），
补签轮更是把当天未签账号一批同秒打完（2026-12-01 实测 Trae 回「本日签到已暂停自动重试」）。
因此签到改由 Router 全包，网关的两类自动任务由 Router 自动停掉：

- **自动守卫**（`server/src/gatewayCheckinSwitch.js`）：每 5 分钟巡检网关签到条目，把
  `enabled` 置 false（停主轮）、`retryTime` 置空（停补签轮）。写入口径是**整条回读 → 只翻这两个字段
  → POST 回写 → 再读核对**（网关 upsert 是整条替换，`time` / `providers` 等业务字段必须原样带回）；
  条目缺 `time` / `providers` 时拒绝回写。网关界面把开关改回来，5 分钟内会被再次停掉；
- **签到主轮**（`checkinMakeup` 的 `boot` 段）：每天 `boot.startTime`（默认 08:00）起**全天错峰**签到，
  23:30 封顶，排不下的号留给次日。每个号不得早于平台自带窗口
  （`providerRows.builtin` / 逐家 `providerTimes`；条目默认 `time` 只是网关主轮起跑时刻，不作下限）
  与滚动窗口 `dailyCheckin.until`；
- **复检轮**（`makeup` 段）：网关原主轮窗口最晚 `timeEnd` **+ 30 分钟**起，只捡当天还没签上的号；
- **晚场轮**（`evening` 段）：每天 19:00–22:00 **只补 Trae**（渠道写死，2026-12-04 架构师确认）。
  Trae 的「暂时拒绝，请稍后手动重试」是风控粘性拒绝——白天连打连拒、晚间放行（网关流水实证
  跨 0 点资格刷新，不是滚动 24h 窗口），被判 manualOnly 的号当天本来直接弃签，晚场每号限 2 次
  补试翻案；22:00 后绝不上游，晚场仍被拒的留次日主轮重新分级（retryPolicy 清空不被今天拦住）；
- 名单取网关 `GET /api/checkin-center` 里今天未签的号，执行走 `POST /api/accounts/checkin {id}`
  单号接口，一次一个号、串行；
- **签到范围**（`checkinMakeup.skipProviders`，默认 `zcode-plugin`）：名单里的渠道不参与签到 ——
  ZCode 只有「每日赠送套餐」一种福利，上游固定回 `no ZCode gift plan to claim`，网关仍把它算进
  今日应签，Router 不再去点。排除按**渠道族**匹配（`shared/checkinScope.js`：族键相同或同源基名
  相同，写 `zcode` / `zcode-plugin` 等效，写 `trae` 会带上 `trae-cn`）；被排除的渠道不进名单、
  不占进度分母，旧进度记录一并清掉。管理台「每日签到 → 签到范围」点渠道胶囊切换，保存即生效；
- 错峰（架构师定的口径）：**同渠道 30–60 分钟、按「每渠道各自记上次时刻」排**（穿插顺序
  也守住）；跨渠道 0–10 秒背靠背；时刻取 max(重试等待, 同渠道间隔)；**三轮共用这一档间隔参数**；
- **失败按回执分级**（`classifyCheckinFailure`）：账号资格 / 未授权 → 当天不再自动试；
  上游要求「稍后手动重试」/ 限流 → 当天不再自动打；「未见积分入账」→ 按已签收尾不重打；
  其余才按「重试次数」重试，**次数按账号当天累计、换轮次不清零**（`shouldRetryAccount`）；
- **进度与网关对账**（`reconcileSignedItems`）：每轮开跑先拿网关「今天已签」名单核对，
  本服务里还没收尾的记录直接改成已签（原失败原因保留在说明里），页面待补数与网关未签数一致；
- 网关窗口读不到时复检轮不自动跑（页面显示「等待网关时间」），手动「立即补签」不受影响；
  网关一个账号都没返回时视为「还没加载完」，整轮不记账、下一分钟重试；
- 管理台「每日签到」页可改参数（同渠道按分钟输入）、开关主轮、手动立即补签；
- 当天进度落 `server/data/checkin-makeup.json`（三轮分账 `rounds`），重启按网关名单续跑（已签上的不再打）。

### 1.5 余额闸与限制器（选号口径，2026-12-07）

Router 只认网关已经算好的两份读数，口径与网关一致，不另立一套：

- **余额读数**（`registry.balanceOf`）：先取网关账号清单的 `sorting.balances`；那里是空值（OfficeAce
  这类渠道）时回落到余额快照的额度读数（`quotaSources` / `windows` 里第一个绝对值窗口，如「总积分 0/350」），
  再退回只读库记录。三条都不通显示「未查询」，**绝不拿 0 冒充未知**；
- **限制器判定**（`registry.blockedByLimiter` ← 快照 `limiterStates`）：网关说「这个号被限制器跳过」，
  Router 同样不选它（`limitedReason='balance'`，页面徽章写「限制器拦下」）。只认**账号级**命中
  （条件组 `models` 为空）；带模型限定的命中不牵连整号；
- **零额度硬闸**（`registry.zeroBalanceBlocked`，Router 自己的口径）：余额读数 `remaining ≤ 0` 且非无限额度
  直接不选，**不依赖保留积分阈值（可能没配）、也不依赖网关限制器快照是否刷新**。读数来源决定新鲜度：
  余额快照看 `usageAt`、账号清单看 `lastSyncAt`，超过 10 分钟没刷新成功就放行（不拿旧 0 长期挡号）；
  库记录（source=db）没有可靠时间戳，不参与硬闸。充值 / 签到补分后下一轮同步自动恢复；
- **快照读数过期照用**：网关就是拿这份读数判的，Router 另设过期阈值反而会放行网关正在拦的号
  （此条只约束限制器判定；零额度硬闸按上一条的新鲜度口径）；
- **页面按来源分文案**（`blockedSource`）：`zero` = 余额读数已归零（Router 硬闸），
  `threshold` = 余额低于保留积分写的阈值（不是真没额度，次日换阈值恢复），
  `limiter` = 网关判定额度真用尽 / Token 周期超限；
- **同一单不重打**（`proxy.js` 的 `limiterBlockedKeys` + `scheduler.select({ exclude })`）：网关回 503
  「所有启用中的账号都被限制器拦下」时不锁号、不退避渠道，但要记住这个「渠道|账号」，本单重试跳过它 ——
  否则同一单会对着同一个空号连打 4~5 次。排除只在一单内生效，不影响其他请求。

### 1.6 保留积分（已停用，2026-12-07 架构师拍板）

**当前状态：已停用（enabled=false）。** 功能代码与页面保留，要用时在页面「启用」+ 填区间即可；停用只停定时轮换。
网关侧规则由两个动作维护（都只在停用时允许，逐号串行、写后回读核对）：

- **还原网关阈值**（`resetThresholds`）：移除本功能写进去的「账号级 / 余额 / 小于 / 跳过」组，账号回到**网关自己的缺省** ——
  缺省含余额跳过的渠道（插件没申报缺省限制器 / CodeArts）移除后补一条与缺省等价的显式规则（`余额 < 1 → 跳过`），
  其余条件组原样带回。**不写空组**：网关只在记录没有任何显式限制器键时才推导缺省，写空组会把缺省永久关掉，
  之后余额为 0 的号也照常被派单；
- **补回网关缺省余额规则**（`restoreDefaults`，接口 `POST /api/router/reserve/restore-defaults`，页面「预览补回清单 / 写回网关」）：
  给缺省被写空的账号补回那条规则，默认 `dryRun=true` 只出清单，写入要显式传 `dryRun=false`。
  只处理缺省含余额跳过的渠道；插件申报「无缺省限制器」的渠道、已有余额跳过组的号、
  用「余额不足自动禁用」的号、读不到插件缺省声明时一律不动。

原设计背景：

- 配置（MySQL `router_setting` 的 `gatewayReserve`）：`enabled` / `dailyAt` / `providers{渠道族:{min,max}}`
  （键写主渠道 id，同族插件条目自动继承同一档区间），管理台「保留积分」页按族分组展示；
  单位跟该渠道余额读数一致（百分比渠道填 2~5，积分渠道按量级填）；
- 取值：每个号每天从区间里取一个整数，按「日期 + 渠道 + 账号」播种 —— 同一天重启不重算、跨天换值，
  同渠道内打散，并与上一次（跨天）相同的值错开一格；
- 执行：默认每天 04:10 起逐号串行写 `PATCH /api/accounts/{id}` 的 `limiterGroups`，
  **只改「账号级 / 余额 / 小于 / 跳过 / 单条件」那一组的阈值**，其余条件组（Token 周期用量、
  按模型 / 额度来源）原样带回；写完逐号回读核对，已经一致的不写；
- 边界：账号用的是「余额不足自动禁用」时不动它（自动禁用不自动恢复）；账号没有余额规则时补一条 skip；
- 进度：`server/data/gateway-reserve.json`（当天逐号结果 + 上次取值，跨天覆盖）；页面可「立即轮换 / 强制重跑今天」；
- 新号自动生效：规则按渠道配、不走逐号配置，新加的号下一轮就带上（当天可点「强制重跑今天」）。

### 1.7 渠道族（同家上游的多个插件条目共享调度状态）

同一家上游在网关里会被拆成多个 provider 条目（主条目 + 命名亲和的插件条目，如 `raccoon` /
`raccoon-plugin`、`trae` / `trae-cn`、`officeace` / `officeace-plugin`）。Router 把它们归成
**一族**共享渠道级状态，避免「小浣熊活跃 + 小浣熊插件活跃」同时打同一家上游（风控要抓的模式）。

- **判族规则**（`shared/channelFamily.js`，纯函数，前后端同一份）：`<base>-plugin` / `<base>-cn`
  且 `<base>` 本身是真实存在的渠道 id → 归入 `<base>` 的族；`base` 不存在的带后缀条目独立成族；
  `-intl` 等其他后缀不参与判族；叠后缀只剥一层。**只认名称亲和**：账号名 / 手机号 / uid 重合
  不是同上游证据（同一批手机号注册了多家平台）；
- **自动更新**：族表在账号同步成功后重算（`index.js` 的 `refreshChannelFamilies` 钩子 →
  `channelState.setFamilyMap`），新加 `xx-plugin` 渠道下一轮同步自动归族，不用改代码；
- **按族共享的状态**（`channelState` 收口在 `stateOf`）：单活跃号、在飞计数与上限、渠道退避、
  换号锁、轮换游标、429 升级计数；条目级惩罚（模型排除 / 图片屏蔽 / 上下文上限 / 号×模型排除 /
  特性限制）同样按族键记；账号冷却按账号 id 记，同族同号共享；
- **Redis 写穿键一律按族键存**（`a2a:router:*`），恢复时旧裸渠道键在族表下自动归一，无需迁移；
- **渠道专属失败规则**（`providerFailureRules.js`）按族命中：规则表里的 provider 是族键，
  `<base>-plugin` / `<base>-cn` 同样吃这条规则；
- **知识库与权重来源按族继承**（`shared/channelMeta.js` / `routeMeta.js`）：插件条目没有独立
  条目时回落主渠道定性（官方 / 黑箱 / 转发形态 / 存疑模型 / 官转判定 / 模型级例外全继承），
  模型清单页徽标与调度扣分档自动跟上；`zcode`（智谱 ZCode 官方客户端）单独收录，
  `zcode-plugin` 回落它；
- **不按族的地方**：单号组仍按真 provider 建（网关侧合不了）；请求流水 / 换号流水 / 账本明细、
  账号级冷却、实测健康分、模型目录计价仍按真渠道 id；
- **按族扩展面**（2026-12-06 二轮，架构师确认「所有页面都得用渠道族」）：
  签到错峰「同渠道 30–60 分钟」按族算（`checkinMakeup` 注入 familyKeyOf，晚场轮 Trae 族含 trae-cn）；
  保留积分配置 `providers{族键:{min,max}}` 成员渠道自动继承，页面按族分组（`gatewayReserve` 注入 familyKeyOf）；
  渠道排序表 `router_channel_order` 一行一族、成员调用数合计（registry 的 fam 归一），
  总览 / Live / 账号页按族分组展示（status 渠道行带 members）；
- **历史 id 归并**（2026-12-07）：同一家上游删了主条目、只剩插件条目后，账本与 `request_daily`
  的旧行在读数时并到当前存活 id（`server/src/channelHistory.js`：只并「已不存在的 id」，
  存活渠道永不改归属，歧义不猜）—— 渠道排序、总览累计、Top 提供商不断成两行；
- **核对入口**：管理台「模型配置中心 → 渠道族」只读页（`GET /api/router/families`），
  列出每族成员、账号数与判定依据；已删除但账本仍有记录的历史成员（如 `officeace`）
  按同一别名规则挂在所属族下只读展示，不参与判族与调度；纯展示、无写入。

### 1.8 外部并发闸（上游是别的号池入口的渠道）

渠道上游是别的号池入口时（当前登记的是 WorkBuddy Hub 渠道 `custom-4d3e7712d39c`，上游是
面板 `/wbhub/v1`，入口并发总闸 4 路），同一份额度还有别的调用方在用，Router 只看自己的在飞数
不知道入口已经满了 —— 选路前先读入口在飞数再决定发不发。

- **闸目标**（`shared/externalInflight.js`，前后端同一份）：渠道 id、入口在飞读数地址、给入口其它
  调用方留几路（`reserve`）。渠道 id 是网关为自定义提供商生成的，提供商删了重建要同步这里；
- **预检**（`server/src/externalInflight.js`）：后台每秒刷新入口读数，选路时同步读快照
  （`scheduler.select` 是同步函数，选路路径里不能 await）。口径是「发出去之后仍给其它调用方留够
  `reserve` 路才放行」，否则**只跳过这一次、不写冷却** —— 满载是「此刻忙」，冷却会把渠道长时间白摘；
- **读不到就放行**：没读数、读数超过 5 秒没刷新成功、返回体缺字段一律放行，不因监控读不到停掉渠道；
- **只读两个字段**：入口读数接口的返回体里带入口的网关密钥，只取 `inflight` / `maxConcurrent`，
  整包绝不进日志、绝不外发；
- **被拒退避**（`providerFailureRules.js`）：入口回 `503` + `panel_inflight_limit` 时不锁号
  （满载不是号坏），整条渠道退避 30 秒，本单换渠道重试；10 分钟内连续被拒满 3 次升到 10 分钟
  （升级计数在内存，重启清零）。被拒规则的命中依赖业务码原样传到 Router；
- **运行参数**在 `config.json` 的 `externalInflight`（总开关 / 刷新间隔 / 过期阈值 / 探测超时 / 地址覆盖），
  时长与路数在 `shared/failureDurations.js` 的 `EXTERNAL_INFLIGHT_POLICY`；
- **核对入口**：管理台「换号规则与失败 → 渠道专属失败」页有被拒规则与预检说明（含入口实时在飞数），
  `GET /api/router/external-inflight` 只读返回各目标的在飞 / 上限 / 读数时刻。
- **余额读数**：该渠道没有网关内置的余额链路，提供商记录（`custom-4d3e7712d39c`）靠 `balanceScheme=sub2api`
  让网关按 Sub2API 方案读入口的 `GET /wbhub/v1/usage`（面板转 hub `/v1/balance-summary` 的只读缓存快照）；
  用「预置 API」重建提供商时要补回这个方案，否则余额列回到「未查询」。

## 二、日报管家与 Agent2API 的关系

一句话：**面板是 Agent2API 的「看板 + 配置手 + 重启按钮」，不是链路上的一跳；模型请求永远不经过 18787。**

- **看板（只读）**：`services/agent2api.js` 用 `node:sqlite` 以 readOnly 打开 `~/.agent2api/agent2api.db`，读余额、签到历史；消耗账本与明细归档由 Router 维护（`agent2api_usage_daily` / `agent2api_usage_row`），面板的三个账本接口只转发 Router，不建表、不跑定时。
- **配置写回**：面板「勾选模型 → 应用」写 `~/.dsh/profiles/web/cordis.patch.yml` 的 `agent2api:` 段，baseURL 固定 18796（写成 18795 会被复核当场拦下），凭据引用 `AGENT2API_API_KEY`（真值在 `~/.dsh/.credentials.yaml`）。
- **重启入口**：面板 Agent2API 页卡头「重启」→ `POST /api/agent2api/router-restart` → `opNssm('agent2api-router','restart')`。Git Bash 没有服务控制权限时走这条。
- **同库不同表**：Router 写 `router_*` 六张表（含渠道排序表 `router_channel_order`）与账本三张表（`agent2api_usage_daily` / `agent2api_usage_row` / `agent2api_state` 的 ledger、archive 键）；面板只写 `agent2api_state` 的勾选键（pick / last_apply / last_catalog）与自己的表；互不写对方的表。
- **一个账号一个管家**：令牌刷新归网关（WorkBuddy 系归对应 hub）；Router 与面板都不代刷。
  **签到全部归 Router**：网关的主轮与补签轮由 Router 自动停掉（`enabled=false` / `retryTime` 置空，
  每 5 分钟巡检），Router 自己从 `boot.startTime` 起全天错峰签到到 23:30，另在网关原窗口结束后
  30 分钟做一轮复检（见 1.4）。
- **面板口径**：模型目录读 Router `/v1/models` 下发的统一代理模型；请求日志 / 消耗小账读 Router 的 `/api/router/ledger*`（数据源是 Router 的两张账本表），统计按「渠道 × 上游模型」聚合。

## 三、工具与开发

| 用途 | 用什么 | 要点 |
|---|---|---|
| 运行时 | Node 22+（服务钉 `F:\nvm\v24.22.0\node.exe`） | 禁止 `F:\nodejs\node.exe`（nvm 符号链接）；ESM |
| 后端 | Fastify 5 + mysql2 + ioredis | 一模块一职责；4 空格；中文注释 |
| 前端 | Vue 3 + Naive UI + Vite | 4 空格；构建产物 `web/dist` 由后端托管 |
| 依赖安装 | `npm install --registry=https://registry.npmmirror.com` | `server/` 与 `web/` 分别装 |
| 测试 | `cd server && npm test` | `node --test`；改动后全量跑 |
| 前端构建 | `cd web && npm run build` | 产物进 `web/dist`；后端不用重启 |
| 查库 | DBX（连接 `日报面板-MySQL`，库 `daily_panel`） | 只读排查看 `router_*` 表；写库走管理台 |
| 查接口 | `xh http://127.0.0.1:18796/healthz` | JSON 用 `jq`；别用 curl 手拼 |
| 查代码 | codegraph（`.codegraph/` 索引） | 先 explore 再改 |
| 服务托管 | NSSM `D:\tools\nssm-2.24-master\win64\nssm.exe` | 不在 PATH，写全路径 |

代码落点：

- `server/src/index.js`：Fastify、静态托管、管理 API、队列与指标启动
- `server/src/proxy.js`：`/v1/models`、`/v1/chat/completions`、失败决策落地
- `server/src/scheduler.js`：选渠道 / 选号 / 排序键（纯逻辑）
- `server/src/registry.js`：池组与账号拓扑、单号组对账、对外模型清单
- `server/src/poolMaintenance.js`：池自动维护纯逻辑（挑自动加模型的候选、清失效归类）
- `server/src/groupReconciler.js`：单号组建 / 改 / 清
- `server/src/channelState.js` + `statePersistence.js`：活跃号 / 在飞 / 锁 / 冷却 / 图片能力屏蔽 + Redis 写穿恢复
- `server/src/failurePolicy.js`：失败分级与重试预算（含图片能力失败 visionUnsupported、渠道参数/上下文不兼容 channelIncompatible、号×模型权限受限 modelRestricted——排除「账号 × 模型」组合，不锁整号）
- `server/src/requestFeatures.js`：请求特征（带图识别，content part 类型判定）
- `server/src/checkinMakeup.js`：每日签到三轮（主轮全天错峰 / 复检捡漏 / 晚场补 Trae：名单 / 排除渠道过滤 / 错峰排期 / 单号签到 / 重试 / 当天进度）
- `server/src/gatewayReserve.js`：保留积分（配置校验 / 每日取值 / 限制器整组合并 / 逐号轮换与回读 / 当天进度）
- `server/src/iterLog.js`：更新日志（git 提交自动叠版本 / 手动收录 / 删除 / 每天 12:00 定时）
- `server/src/updateCheck.js`：上游更新检测（`git ls-remote` + `merge-base`，给其他部署实例提示拉代码）
- `server/src/gatewayUpdate.js`：网关版本检测（只读网关 `/api/update/status`，有新版本时顶栏提示）
- `server/src/externalInflight.js`：外部并发闸（后台刷新上游入口在飞读数 / 选路同步预检 / 被拒升级计数，见 1.8）
- `server/src/gatewayDb.js`：网关 SQLite 只读入口（`withDb` / 生产口径 SQL 片段 / 汇率与折算 / 聚合速度）
- `server/src/ledger.js`：消耗账本（每小时第 8 分同步 / 月折叠 / `ledgerBrief` 小账读数 / 汇总视图）
- `server/src/requestArchive.js`：明细归档（每 10 分钟搬瘦字段 / 每天 04:10 折叠 / 请求日志分页与合计）
- `server/src/channelRank.js`：渠道排序表（按账本累计调用编 `sort_no`，所有页面渠道先后只认它）
- `server/src/channelHistory.js`：历史渠道别名（已删除的历史 id 在读数时并到当前存活 id，排序 / 累计 / Top 提供商共用）
- `shared/`：模型元数据、渠道元数据（含渠道简称 `shortLabelOf`）、签到范围排除判定（`checkinScope.js`，前后端同一份）、换号原因文案
- `web/src/views/`：管理台页面（菜单四组：概览 / 模型（清单 / 档位 / 评分 / 名次 / 通道核对）/ 诊断 / 系统；配置与参考页收「设置」页二级导航 SETTING_TABS，四组：调度参数 / 调度规则 / 换号规则与失败 / 参考与系统；换号规则拆为五环总览 + 定需求 / 渠道候选 / 挑模型排序 / 定号换号 / 失败重试五个阶段页，另设渠道专属失败页（LobsterAI / Loomy / Trae / Tabbit）；规格档位归模型配置中心只读组（页面仍可编辑，一般不改），见 `web/src/App.vue` 的 NAV_GROUPS；
  「模型档位」（id mapping）= 加模型的唯一写入口，id 与组件不变）

## 四、数据真源

| 数据 | 位置 | 谁写 | 说明 |
|---|---|---|---|
| 路由策略 | MySQL `router_setting` / `router_tier` / `router_model_tier` / `router_meta` / `router_task_fail` | 管理台（routingStore） | 唯一真源；首启建表 + config.json 灌种子；保存全量重写 + 版本锁（409）；库不可用降级本地文件、代理照跑、保存 503 |
| 渠道排序 | MySQL `router_channel_order`（provider / requests / tokens / sort_no / updated_at） | registry 的「渠道排序」任务（30 分钟一轮） | 所有页面渠道先后的唯一真源：按消耗账本累计调用从多到少编 `sort_no`；账本读不到沿用上一份；总览卡片 / 账号页 / 模型清单 / 保留积分 / 日报管家账号页都读它 |
| 惩罚状态 | Redis `a2a:router:*`（cool / chan / strike / feat / mexcl / amexcl / novis / ctxcap） | channelState 写穿 | 值存绝对时间戳；启动只恢复 `until > now`；Redis 挂 → 纯内存照跑；`novis` = 图片能力屏蔽（只挡带图请求），`ctxcap` = 上下文上限（只挡超限请求），`amexcl` = 号×模型排除（403 号×模型权限受限，如豆包工作 doubaowork_model_restricted：不锁整号，只挡该号在该模型上的服务） |
| 请求流水 | `server/data/requests-YYYYMMDD.jsonl` | proxy | 每行一次尝试，含路由决策；7 天滚动 |
| 换号流水 | `server/data/switches-YYYYMMDD.jsonl` | channelState | 换自谁 / 换到谁 / 原因 / 候选快照；7 天滚动 |
| 补签进度 | `server/data/checkin-makeup.json` | checkinMakeup | 当天两轮的名单与逐号结果（`rounds` 分账）；跨天重置；重启按网关名单续跑 |
| 保留积分进度 | `server/data/gateway-reserve.json` | gatewayReserve | 当天逐号结果 + 上一次的取值（用于「每天不同」校正）；跨天覆盖；重启不丢当天结果 |
| 迭代记录 | MySQL `router_iter_log` + `server/data/.iterSyncHead` | iterLog | 每天 12:00 自动收录 git 新提交，v1.x 递增；首次只记基线不回溯；基线丢失只重置不重收 |
| 消耗账本 | MySQL `agent2api_usage_daily`（period=day / month 两层）+ `agent2api_state` 的 `ledger_last_sync` | ledger | 每小时第 8 分读网关 `requests` 日聚合折叠；历史日行只增不减（网关清库不缩小账本）；两个月前日行压成月行；`cost_cny` 按同步当时 `routing.usdCny` 折算冻结 |
| 明细归档 | MySQL `agent2api_usage_row`（瘦字段，留 3 天）+ `agent2api_state` 的 `archive_watermark` / `archive_last_sync` | requestArchive | 每 10 分钟按 `row_id` 水位增量搬运 + 回扫最近 30 分钟；每天 04:10 折进日汇总后删明细；请求日志页从这里出 |
| 服务日志 | `server/data/router.log`、`router-stdout.log`、`router-stderr.log` | NSSM 与进程 | 排查先看这里 |
| 网关库 | `~/.agent2api/agent2api.db` | 网关自己 | Router 只读余额 / 流水 / 签到；**绝不写** |
| DSH 配置 | `~/.dsh/profiles/web/cordis.patch.yml` | 面板 applyRoute | 只碰 `agent2api:` 段；写前备份、写后校验 |
| 凭据 | `~/.dsh/.credentials.yaml` | 人 / 面板补占位 | 值名 `AGENT2API_API_KEY`；只读，不进日志 |

## 五、重启手册

### 5.1 Router（最常用）

改 `server/src/**` 后必须重启服务；手动 `node src/index.js` 会抢 18796（EADDRINUSE），禁止。

| 方式 | 操作 | 适用 |
|---|---|---|
| A 面板按钮（首选） | 日报管家 → Agent2API 页 → 卡头「重启」= `POST http://127.0.0.1:18787/api/agent2api/router-restart` | Git Bash 没有服务控制权限时 |
| B 管理员终端 | 提权 PowerShell：`& 'D:\tools\nssm-2.24-master\win64\nssm.exe' restart agent2api-router` | 本机有管理员权限 |
| C 停 / 启 | `nssm stop agent2api-router` → `nssm start agent2api-router` | 需要完全冷启动 |

- 服务配置（勿改错）：Application `F:\nvm\v24.22.0\node.exe`，AppDirectory `F:\idea-workspase-skills\agent2api-router\server`，AppParameters `src/index.js`，账号 LocalSystem，开机自启。
- **重启成功唯一硬标准 = 18796 端口 PID 变了**：`netstat -ano | grep 18796`。`/healthz` 返回 ok 不能证明重启过。
- 重启后核对：`/healthz` 返回 ok；`/api/router/status` 看网关探活与各同步任务时间；Redis 有存量惩罚时看 `persistence.restoredAtBoot` 是否 > 0。
- 前端改动只 `npm run build`，不用重启后端；浏览器强刷，避免旧 `index.html` 缓存。

### 5.2 网关 Agent2API

- 不是 NSSM：桌面程序，`HKCU\...\Run` 项 `C:\Program Files\Agent2API\agent2api.exe --autostart`，登录自启；数据目录 `~/.agent2api`。
- 重启走它自己的退出 / 启动入口；别在它加载插件时硬杀进程（会打断插件并写假报错）。
- Router 不要求网关同时在：启动后每 3 秒探 `GET /health`，探到才跑首轮全量同步；探不到就等（日志每 60 秒一条），HTTP 照常对外。
- 本机冒烟 / 开发实例必须隔离：`AGENT2API_PROXY_HOME` 指空临时目录、`AGENT2API_PROXY_PORT` 用临时端口（如 13065）、`AGENT2API_HOST=127.0.0.1`；绝不与正式版共用 `~/.agent2api` 和 18795（细则见 `D:\tools\Agent2API\AGENTS.md`）。

### 5.3 日报管家面板

面板自己的重启（提权 `nssm restart daily-report-panel`、硬标准 18787 PID 变）见 `F:\idea-workspase-skills\daily-report-panel\AGENTS.md` 运维铁律，本仓库不重复。

### 5.4 开机顺序

三件套（网关 / Router / 面板）先后不定都能自愈：Router 先起就等网关探活；任务失败按 10s → 20s → 40s → 60s 退避，封顶 60 秒且不超过各自正常间隔。

## 六、红线

1. **不写网关库**：`~/.agent2api/agent2api.db`（含 `-wal` / `-shm`）只读；不存任何账号凭证。
2. **Key 不外泄**：只从 `~/.dsh/.credentials.yaml` 或 `AGENT2API_API_KEY` 读；不进日志、不进前端接口、不进文档。
3. **对网关只写这些类**：`a2a-acct-*` 单号组（建 / 改 / 清多余）、池组成员名单（加 / 移出 / **补挂成员的账号清单**——2026-12-01 架构师确认放宽，组级 strategy / sticky 等其他字段不动）、多余单号组清理（`group: null`）、**模型启停**（`POST /api/models/state`）与**模型映射推理等级**（`POST /api/models/mappings`）——2026-12-02 架构师确认：前者只由「模型启停清理」任务禁用「已启用、不在池、规格缺一项或价格超上限」的模型，后者只由「模型映射等级」任务把启用中映射设成该模型登记的最高档。
   另加三类网关写操作（都只走 HTTP 接口，不写库）：
   ① **签到调用**——补签调 `POST /api/accounts/checkin {id}`，一次一个号、串行错峰；
   ② **网关签到条目停用**——`POST /api/checkin-schedules` 整条回写，**只翻 `enabled` 与 `retryTime`
   两个字段**（`time` / `timeEnd` / `providers` / `providerTimes` 等业务字段必须原样带回），
   由「网关签到自动守卫」每 5 分钟巡检执行；缺 `time` / `providers` 的条目拒绝回写；
   ③ **账号余额限制器阈值**——`PATCH /api/accounts/{id}` 的 `limiterGroups`，**只改「账号级 / 余额 /
   小于 / 跳过 / 单条件」那一组的 `threshold`**，其余条件组与字段必须原样带回；只由「保留积分」任务
   （每日轮换）与页面手动触发执行，逐号串行、写后回读核对（见 1.5）。
   另有「还原网关阈值 / 补回网关缺省余额规则」两个动作也走同一个 `limiterGroups` 写入口：
   只增删「账号级 / 余额 / 小于 / 跳过 / 单条件」那一组（缺省含余额跳过的渠道按 `余额 < 1 → 跳过` 写），
   其余条件组原样带回；**禁止写空组**（会把网关缺省永久关掉）；补回默认只预览，写入要显式 `dryRun=false`。
4. **转发 `model` 必须是 `acct-*` 单号组 id**：否则网关静默回落全局路由、跨 provider 换号。
5. **渠道约束**：每渠道单活跃号、在飞不超过 `maxInFlightPerChannel`（默认 2）、换号锁互斥、不做时间轮换；换号只在失效 / 冷却 / 停用 / 模型不支持 / 手动时发生。**渠道级约束按「渠道族」生效**（见 1.7）：同一家上游的多个插件条目共享单活跃号 / 在飞 / 冷却 / 换号锁 / 条目级惩罚。
6. **配置只走 routingStore**：保存是全量重写 + 版本乐观锁；不绕过它直接改表或热改 config.json；`server/config.json` 只做启动引导与首灌种子。
7. **不入库**：`server/config.json`（含 MySQL / Redis 密码）、`server/data/`、`memory-ai/`、`web/dist/`、`node_modules/`、`.codegraph/`。
8. **不碰上游本体**：不重构、不修改 Agent2API 网关源码 / 配置 / 插件；它的问题按 `D:\tools\Agent2API\AGENTS.md` 的排障规矩来。
9. **共享 Redis 只碰 `a2a:router:` 前缀**：禁止 `FLUSHALL`、`KEYS *`；别的系统清库只影响重启恢复，不影响运行期。
10. **面板边界**：消耗账本（`agent2api_usage_daily` / `agent2api_usage_row` / `agent2api_state` 的 ledger、archive 键）归 Router 写、面板只读转发；除此之外 Router 不写面板的表（`agent2api_state` 的 pick / last_apply / last_catalog 仍归面板）。为 Router 改面板属跨项目改动，另案确认。
11. **禁止直连生产 `acct-*` 组做探测 / 模拟请求**：绕过 Router 直连会让同渠道多个号在几分钟内先后活跃，
   正是上游风控要抓的模式。任何探测只能用隔离实例（`AGENT2API_PROXY_HOME` 临时目录 + 临时端口 + 专用测试号），
   或先经架构师明确同意；探测请求也要逐条串行、同账号限频。

## 七、已知坑（细节在 memory-ai）

- **ioredis 四坑**：`SCAN MATCH` 不自动补前缀；`scan` 返回的键自带前缀、喂 `mget` 会双前缀；`enableOfflineQueue:false` 就绪前命令被拒（恢复先等 ready）；共享实例要密码（只进 config.json）。→ `memory-ai/惩罚状态Redis持久化-2026-12-01.md`
- **开机顺序**：网关没起就同步会整页空；必须先探活再跑首轮全量。→ `memory-ai/开机探测与失败重试-2026-12-01.md`
- **换号审计**：三类触发源 switch / failure / activate，`requestId` 贯穿两条流水。→ `memory-ai/换号决策审计流-2026-12-01.md`
- **旧 `index.html` 缓存**：页面改了没生效，先强刷 / 清缓存，再怀疑后端。
- **网关账号清单余额可能为空**：OfficeAce 这类渠道在 `sorting.balances` 里给 null，真额度只在余额快照的
  额度窗口里。只认账号清单会让 Router 把「额度已用满」的号当健康号一直派单，网关则每次回 503
  「已跳过 1 个账号」。读余额必须走完整回落链（见 1.5），别只看一个字段。
  → `memory-ai/兼容读额度-2026-12-07.md`
- **`router-stderr.log` 历史 `normalizeModelId` SyntaxError**：旧版本残留，不是现网问题。
- **单号组上限 500**：当前 110 + 8 个池组，远低于上限；对账只增不删也要盯总量。
- **池组失效引用**：池里引用了已不在账号表的号，对账时单列跳过，不静默丢。
- **网关自动签到会触发风控**：网关主轮对滚动窗口账号同秒连打、补签轮把当天未签账号一批同秒打完（Trae 回「本日签到已暂停自动重试」）；Router 每 5 分钟巡检并自动停掉两类自动任务（`enabled=false` / `retryTime` 置空），签到全部由 Router 全天错峰执行（见 1.4）。→ `memory-ai/每日补签错峰改造-2026-12-01.md`
- **豆包工作上下文实限约 128K（目录标 300K）**：大请求上游回 710020202（`doubaowork_invalid_input`）；Router 按「渠道参数/上下文不兼容」换渠道重试，并记上下文上限（失败估算 × 0.8、6 小时），超限请求绕过该条目。→ `memory-ai/豆包上下文超限换渠道-2026-12-02.md`
- **账本与明细归档归 Router**：写与定时都在 `server/src/ledger.js` / `requestArchive.js`；日报管家的三个账本 GET 只转发 `/api/router/ledger*`，面板不再建表、不再跑定时。面板重启 / 停机不影响账本同步；Router 停机时面板对应页面显示「—」，不会补 0。
- **写空 `limiterGroups` 会永久关掉网关缺省**：网关只在记录没有任何显式限制器键时才推导缺省（余额 < 1 → 跳过）；一旦写了空组，记录里会物化 `limiterGroups: []` + `lowBalance: off`，缺省不再生效，余额 0 的号照常被派单、网关也不拦。还原 / 补回一律按「缺省等价规则」写，不写空组。→ `memory-ai/还原写空组关掉网关缺省-2026-12-07.md`

## 八、文档与记忆

- 对外行为 / 配置变化：先改 `README.md`；本文件只维护链路、工具、重启与红线。
- **页面描述必须同步**：任何行为 / 规则改动（失败分级、锁规则、重试口径）都要同时更新管理台页面——失败分级改 `web/src/views/SwitchRules.vue`，锁规则目录改 `server/src/lockRules.js`；页面没写等于没交付。
- **时长只有一个真源**：所有失败处置与重试时长、上下文阈值统一在 `shared/failureDurations.js`（前后端同一份）；后端 `config.js` / `failurePolicy.js` / `proxy.js` / `lockRules.js` 与前端页面都从这里读，禁止再写字面量；改时长只改这一处，`server/test/failureDurations.test.js` 会比对 `DEFAULTS.routing` 防漂移。
- 踩坑与验证记录写 `memory-ai/`（中文名 + `-YYYY-MM-DD` 后缀），更新 `memory-ai/MEMORY.md` 索引；`memory-ai/` 不入 git。
- 临时文件放 `memory-ai/tmp/<任务名>/`，任务收尾删除。
- 说明类文档只写现状与做法，不写变更叙事；修订时间只保留文末一处。

最后修改：2026-12-07