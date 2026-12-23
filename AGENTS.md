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
2. Router 按请求上下文与输出需求选规格档，再按「尝试顺序（本单可服务条目的最小规格档，1 起；低档有实测且健康分差距到阈值时高档越档先试，中性不让位）→ 模型评分 → 实测健康分 → 官方性 →〔成本〕→ 粘性 → 处理中 → 最久没服务」选渠道，取该渠道当前活跃号（首次激活 / 换号时按选号策略挑号，见 1.5）。渠道上游是别的号池入口时先过外部并发闸（见 1.8），闸拦下就跳过这条渠道、换下一条。「渠道参数 / 上下文不兼容」类失败（豆包 710020202 / tabbit 工具预算 / codearts 10MiB）不罚换号锁，且该「渠道 × 模型」条目本单排除不再重撞。codearts 裸 400（`Upstream HTTP 400`，插件解析不出上游业务码时的通用文案）按账号处理：只冷却该号 30 分钟（`FIXED_FAILURE_SEC.codeartsBare400Lock`），渠道不退避、不加失败换号锁，本单换渠道重试；实测撞它的号余额读数为 0（网关随后回 503「限制器拦下」）。
3. 把请求改写成该（渠道, 模型, 账号）的单号组 `acct-*` 转发网关；组内只有一个号，网关不再自己挑号。
4. 上游响应原样回传（SSE 不缓冲）；失败按 429 / 401 / 403 / 5xx 分级冷却、退避、换渠道或换号。
   429 升级锁号只认「多号同撞」：同一渠道（族）在最近 `rateLimitEscalateWindowSec`（默认 1 小时）内
   撞满 `rateLimitEscalateCount`（默认 3）次且涉及 ≥ `rateLimitEscalateAccounts`（默认 2）个不同账号
   才升级成锁号 + 整渠道退避；单个号反复撞只按上游给的恢复时间冷却该号（同号自己撞满
   `rateLimitEscalateSameAccountCount`（默认 6）次是单号渠道的兜底，0 = 关掉兜底，升级次数 0 = 整条关）。
   **账号门槛按族内可服务号数收敛**：调度器把选中族本单可服务号数（同族可服务条目账号并集）传给
   `noteRateLimit`，族内只剩 1 个能接单的号时账号门槛按 1 个号判（否则「≥2 个号」永远满足不了）。
   换号锁（稳定锁）在激活 / 换号 / 失败时写，另在**每次沿用现有活跃号接请求**时续期：
   剩余锁窗不足 `switchLockRefreshWithinSec`（默认 300 秒）就补到 `switchLockRefreshToSec`（默认 600 秒），
   只补不缩 —— 渠道一直有活干就一直不换号（`channelState.refreshSwitchLock`，proxy 的 `score === 0` 分支）。
5. 正常梯队与候选梯队都没有可用渠道 → 先进先出排队；排队超时或队列满 → 429 并带 `Retry-After`。
   **此刻有几条渠道能接单**由 `select({ probe: true })` 只读探测算出（同一套门卫，不推进游标 / 不选活跃号 / 不写锁），
   经 `GET /api/router/availability` 给大屏与管理台状态带展示；口径是**纯文本小请求**，带图 / 带工具 / 大上下文会再少几条。
   同一接口的 `rows` 是逐族逐条表（`available` / `candidate` / `blocked` + 原因码），大屏底区「可用渠道」表格读它。
   **候选渠道（第二梯队）**（`routing.candidateProviders`，默认空 = 不启用）：名单里的渠道族正常选路时不参与
   （调度器排除，不进排名不占并发位）；正常渠道接不住当前请求——并发满 / 要排队 / 换号锁拿不到 / 没号可换——
   **立刻**改用候选渠道接单（`candidatesOnly`），不等队列满 20、不等排队 45 秒、不等请求失败；
   候选与正常渠道**完全按同一套门禁 / 换号 / 重试预算走**，不是特殊通道；候选也接不住才排队或 429。
   请求流水 attempt 行带 `candidate: true`。旧键 `fallbackProviders` 只做读取兼容，保存后统一写 `candidateProviders`。
   运行参数页「候选渠道（第二梯队）」可配，保存即生效。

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
- 错峰（架构师定的口径）：**同渠道 10–20 分钟、按「每渠道各自记上次时刻」排**（穿插顺序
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
- **余额区间限制（迟滞）**：`routing.balanceRange` 按渠道族配 `{ floor, ceil, window, note }`（当前小浣熊 `raccoon-plugin` Credits 100–1000、trae 200–1000、AutoClaw 300–1500、LobsterAI 100–1000、QuWork 50–1000、Meoo 500–1500；`dumate` / `modelscope` / `codar` 不配，原因见 memory-ai）。`note` 是备注（≤200 字，页面备注列编辑）。
  读数达到 `ceil` 才放量、回落到 `floor` 才重新攒分；标记按账号落 `server/data/balance-range.json`，
  **不跨天清零**。Registry 的 `balanceGate` 把攒分中的号记成 `limitedReason=balanceRange`（`blockedSource=range`）；
  网关余额跳过组的阈值由 `balanceRange.js` 每 5 分钟校准成 `floor`（整组带回、写后回读，修过期 `sourceId`），
  与「保留积分」等限制器写入共用进程内 `limiterWriteLock` 串行；配置保存严格校验（空值 / 越界 / 同族重复 400），
  在跑的校准遇到配置变更会停手并按新配置补跑。
  读数优先取 `usage.windows`，没有 windows 的渠道（trae / AutoClaw）回退取 `usage.quotaSources` 第一条绝对额度；
  百分比读数不参与、缺失 `remaining` 不当 0；读数缺失 / `usage.stale` / 超过 6 小时不更新按「没有证据不罚号」放行，
  页面标「读数缺失 / 过期」；读数窗口或单位变化重置放量标记。活跃号因区间限制停选时允许不等换号锁换到同渠道可用号。
  停用功能或移除渠道时自动还原网关阈值（首次写入前记底稿，只还原仍等于本功能写入值的账号；没有底稿按网关缺省口径）。
  页面「余额区间限制」，接口 `GET/PUT /api/router/balance-range`、`POST /api/router/balance-range/calibrate`、`POST /api/router/balance-range/restore`。
  **跨接入（2026-12-23 起）**：接入层的渠道同样吃这套迟滞判定（WorkBuddy2API Hub 等）。
  配置键：Agent2API 用裸渠道 id（`raccoon-plugin` / `trae`…，现有配置不动）；接入层用复合键（`workbuddy2api::wb`），同名渠道各配各的。
  状态键：接入层的号用 `接入id::账号id`，Agent2API 的号仍用裸账号 id（现有放量标记不迁移）。
  读数：接入层由适配器把逐号余额造进 `usage.windows`（`credits.remain`/`total` → `Credits` 窗口，来自 `/v1/pool-accounts`，不需要面板密码）；
  `accessHub.isAccountRoutable` 里叠区间闸（`account.balanceRange.blocked` → 不可路由），`hub.refresh` 合并时现算（`balanceGate` 注入）。
  网关阈值校准 / 还原只对 `agent2api` 有效（接入层没有 `limiterGroups` 可写），页面不显示那两个按钮，接口传别的 `access` 回 409。
  页面：Agent2API 用 `#agent2api/balancerange`，其它接入走通用页 `#<接入>/acc-balancerange`（共用 `BalanceRange.vue`，按 `?access=` 过滤）。
- **选号策略**（`routing.accountPickMode`，默认 `expiry`）：渠道选定后从候选号里挑谁。`expiry` = 积分最快到期
  且还有剩余的号优先（判据在 `shared/creditExpiry.js`，排除快照 / 每日回满 / 流水 / 不限四类），
  没有到期读数、或 `usage.at` 超过 `creditExpiryFreshSec`（默认 3600 秒）没刷新的号按游标顺序垫后；
  `cursor` = 从轮换游标位置起挑下一个过门卫的号（想回退去运行参数页切）。
  只在首次激活 / 换号时生效，活跃号直连（档 0）不主动换，不新增换号触发。
  管理台「设置 → 调度参数 → 选号策略」改，保存即生效。

### 1.6 保留积分（已停用，2026-12-07 架构师拍板）

**当前状态：已停用（enabled=false）。** 功能代码与页面保留，**左栏菜单与「定时任务」页都不展示**（`#/reserve` 深链仍可进页面），
要用时进页面「启用」+ 填区间即可；停用只停定时轮换，任务行随启用状态自动出现 / 隐藏。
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

- **判族规则**（`shared/channelFamily.js`，纯函数，前后端同一份）：显示名桥接 / 插件包来源 /
  `<base>-plugin` / `<base>-cn` 名称亲和（`<base>` 本身是真实存在的渠道 id）自动归族；另有
  显式同上游登记（当前 `autoclaw-intl` → `autoclaw`，AutoClaw 国内版 / 国际版同族，2026-12-20
  架构师确认）；`base` 不存在的带后缀条目独立成族，`-intl` 等其他后缀不参与名称亲和；叠后缀只剥一层。
  **只认名称亲和与显式登记**：账号名 / 手机号 / uid 重合不是同上游证据（同一批手机号注册了多家平台）；
- **自动更新**：族表在账号同步成功后重算（`index.js` 的 `refreshChannelFamilies` 钩子 →
  `channelState.setFamilyMap`），新加 `xx-plugin` 渠道下一轮同步自动归族，不用改代码；
- **按族共享的状态**（`channelState` 收口在 `stateOf`）：单活跃号、处理中请求数与上限、渠道退避、
  换号锁、轮换游标、429 升级计数；条目级惩罚（模型排除 / 图片屏蔽 / 上下文上限 / 号×模型排除 /
  特性限制）同样按族键记；账号冷却按账号 id 记，同族同号共享；
- **Redis 写穿键一律按族键存**（`a2a:router:*`），恢复时旧裸渠道键在族表下自动归一，无需迁移；
- **渠道专属失败规则**（`providerFailureRules.js`）按族命中：规则表里的 provider 是族键，
  `<base>-plugin` / `<base>-cn` 同样吃这条规则；
- **知识库与权重来源按族继承**（`shared/channelMeta.js` / `routeMeta.js`）：插件条目与显式同上游
  成员（`autoclaw-intl` 回落 `autoclaw`）没有独立条目时回落主渠道定性（官方 / 黑箱 / 转发形态 /
  存疑模型 / 官转判定 / 模型级例外全继承），
  模型清单页徽标与调度扣分档自动跟上；`zcode`（智谱 ZCode 官方客户端）单独收录，
  `zcode-plugin` 回落它；
- **不按族的地方**：单号组仍按真 provider 建（网关侧合不了）；请求流水 / 换号流水 / 账本明细、
  实测健康分、模型目录计价仍按真渠道 id；
- **锁号作用域（`routing.lockScope`）**：`account`（默认）只锁被拒的那一个号；
  `channelEgress` 时 **429 真限流** 锁「同渠道 + 同出口」下的全部号 —— 上游风控认的是
  「同一家上游 + 同一出口 IP + 短时间多个号」，同一出口的兄弟号一起歇，换个出口（另一个 IP）
  再试上游可能就放行。额度耗尽（402）/ 凭证失效（401）/ 特性限制是账号自身状态，仍只锁该号。
  出口是**账号的属性**（网关里每个号配自己的代理），「同渠道同出口」的成员每次失败落地**现算**
  （`server/src/egressScope.js`），账号改代理配置成员立刻跟着变，不缓存。
  出口键取 `host:port`（不取 label：label 可改可重名），`direct` 一桶、代理解析失败（`fail`）
  不参与连带（地址不可信，合并会把不同 IP 误判成同桶）。
- **按族扩展面**（2026-12-06 二轮，架构师确认「所有页面都得用渠道族」）：
  签到错峰「同渠道 10–20 分钟」按族算（`checkinMakeup` 注入 familyKeyOf，晚场轮 Trae 族含 trae-cn）；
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

渠道上游与别的调用方共用同一份号池 / 额度时（WorkBuddy 这一路：Router 直连 hub 按真实账号选路，
DSH 的 `wbhub-pool` 段仍走面板入口 `/wbhub/v1`），Router 只看自己的处理中请求数，不知道面板入口已经满了 ——
选路前先读入口处理中请求数再决定发不发（DSH 忙时 Router 让路）。

- **闸目标**（`shared/externalInflight.js`，前后端同一份）：渠道 id（裸）、入口处理中读数地址、给入口其它
  调用方留几路（`reserve`）、这条渠道属于哪个接入（`access`，规则表按它归属）。
  当前唯一目标：`workbuddy2api` 直连接入的 `wb` 渠道，读数地址仍是面板「统一网关」总览
  `/api/uni/overview`（Router 不经过面板后，这份在飞数只反映 DSH 的流量）；
- **预检**（`server/src/externalInflight.js`）：后台每秒刷新入口读数，选路时同步读快照
  （`scheduler.select` 是同步函数，选路路径里不能 await）。口径是「发出去之后仍给其它调用方留够
  `reserve` 路才放行」，否则**只跳过这一次、不写冷却** —— 满载是「此刻忙」，冷却会把渠道长时间白摘；
- **读不到就放行**：没读数、读数超过 5 秒没刷新成功、返回体缺字段一律放行，不因监控读不到停掉渠道；
- **只读两个字段**：入口读数接口的返回体里带入口的网关密钥，只取 `inflight` / `maxConcurrent`，
  整包绝不进日志、绝不外发；
- **被拒退避**（`providerFailureRules.js`）：入口回 `503` + `panel_inflight_limit` 时不锁号
  （满载不是号坏），整条渠道退避 30 秒，本单换渠道重试；10 分钟内连续被拒满 3 次升到 10 分钟
  （升级计数在内存，重启清零）。被拒规则的命中依赖业务码原样传到 Router；规则按闸目标的 `access` 归属，
  `wb` 那条属 `workbuddy2api` 接入；
- **运行参数**在 `config.json` 的 `externalInflight`（总开关 / 刷新间隔 / 过期阈值 / 探测超时 / 地址覆盖），
  时长与路数在 `shared/failureDurations.js` 的 `EXTERNAL_INFLIGHT_POLICY`；
- **核对入口**：管理台「换号规则与失败 → 渠道专属失败」页有被拒规则与预检说明（含入口实时处理中数），
  `GET /api/router/external-inflight` 只读返回各目标的处理中 / 上限 / 读数时刻。
- **余额读数**：`workbuddy2api` 直连 hub，逐号余额读 hub `/v1/pool-accounts` 的 `credits`、出口合计读
  `/v1/balance-summary`（hub 网关密钥）；旧面板 `/wbhub/v1/usage` 没有消费者。

### 1.9 接入层（多反代网关）

Router 同时接多个反代上游，每个上游是一个「接入」，由 `server/src/access/` 下的适配器翻译成统一拓扑；
内核（scheduler / proxy / channelState）只认 `AccessHub`，不再直接认 Agent2API。

- **契约**：`access/contract.js` 定义快照形状（channels / accounts / models / pools）与适配器方法
  `snapshot / resolveTarget / isTargetReady / isAccountModelBlocked / isAccountRoutable / isModelEnabled /
  entryPricing / classifyError`；`access/hub.js` 合并多家快照、按复合键分派。
- **复合键**：`channelKeyOf(accessId, channelId)` → `接入id::渠道id`。调度状态（单活跃号 / 处理中 / 冷却 /
  换号锁）、Redis 键、流水、锁页全部按复合键；知识库（模型评分 / 官方性 / 归类 / 实测健康分）、人工视觉工具
  名单、`contextLimits`、渠道专属失败规则、外部并发闸按裸渠道 id。scheduler 在成员循环里同时维护两者，
  改动时别把两者用反。
- **渠道族**：hub 的族表按复合键归并（`agent2api::raccoon-plugin` → `agent2api::raccoon`），
  `channelState.setFamilyMap` 只认 Map；Agent2API 专属功能（签到 / 保留积分 / 渠道族页）另用
  `agent2apiFamilyMap()` 的裸键表。
- **Redis 迁移**：旧裸 provider 键在 `persistence.restore` 里经 `mapProvider` 映射到 `agent2api::<旧id>`；
  新复合键原样恢复。`accountExists` 只按该接入自己的账号清单校验，别拿全局清单判（另一家先同步完会误杀）。
- **zcode2api 接入**：单渠道反代，账号与额度只读它自己的 SQLite；单号控制靠「每号一组 + 每组一把专用 key」，
  写操作只限建 `a2a-acct-*` 组 / key、把账号 `group_id` 移到该组（带 `expected_group_id`）。
  管理密码从 `adminPasswordFile` 读、只换会话 token；key 明文只在内存缓存，重启经 `/api/keys/{id}/secret` 回填。
  `manageAccounts=false` 只观测、不参与选路。**不写它的 SQLite**。
- **workbuddy2api 接入（显示名 WorkBuddy2API Hub）**：直连 hub 本体（18791），**Router 按真实账号选路**
  （单活跃号 / 换号锁 / 冷却 / 排队都走 Router 自己的逻辑）。账号从 hub `GET /v1/pool-accounts` 取
  （只读内存快照、网关密钥）；模型目录读 `/v1/models`；逐号余额取 `credits`、出口合计读 `/v1/balance-summary`。
  出站走 hub 定址口 `/u/<ref>/v1/chat/completions`：**`wb` 出口（realm=cn）用裸 uid**，只有 codearts / raccoon
  出口才带 `<realm>:` 前缀（hub 只认这两个前缀，`cn:` 会被当整串 ref 解析回 404）。
  三条渠道按 hub 的 X-Realm 出口划分（`wb` / `codearts` / `raccoon`，`channels` 开关控制，当前只开 `wb`）。
  **WorkBuddy 账号出口代理**由 hub 的 `proxySlot` 管：本机九号分本机直连 / 阿里云 SOCKS5 / 腾讯云 SOCKS5 三组（每组三号）；云端只签到 hub 的同号绑定保留 `slot-1`（本机 `127.0.0.1:3330`，阿里云出口）/ `slot-2`（腾讯云 `49.234.196.207:3330`），未绑号走云端直连（阿里云出口）。两端槽 ID 与逐号绑定保持一致，面板每天推令牌会把 `proxySlot` 原样带到云端；云端只有阿里云 / 腾讯云两种出口 IP。hub 的 `/v1/pool-accounts` 只回代理槽名 + host:port（不带账密），适配器放进 `meta.proxy`；账号页显示出口，`lockScope=channelEgress` 按真实 host:port 连带同出口的号（换号锁与其它门卫不变）。
  账号与额度页按调度口径排：渠道顺位（排序表）→ 渠道内选号顺序（`orderAccountsForPick`，游标只读不推进）；
  显示当前活跃号、换号锁 / 渠道退避 / 处理中（渠道运行态），本侧冷却附原因与同出口连带，
  「按模型额度与限流」列合并 Hub 面板限流与 Router 本侧「号 × 模型」排除，「区间」列显示余额区间限制状态。
  **余额区间限制**：逐号余额（`/v1/pool-accounts` 的 `credits.remain`/`total`）由适配器造进契约 `usage.windows`
  （`Credits` 窗口），余额区间限制（迟滞）读的就是这条窗口 —— 配置键写复合键 `workbuddy2api::wb` 这类
  （与 Agent2API 的裸渠道键不撞，同名渠道各配各的）。这份读数来自 hub 的**内存缓存**（hub 侧红线：不主动打上游），
  更新节奏 = hub 看板刷积分的节奏，不是 Router 推的。**hub 这边没有网关阈值可写**（零网关写操作），
  只有 Router 侧选路这一层判定，页面不显示校准 / 还原按钮。
  能力位：`singleAccount: true`、`balance: true`、`catalog: true`、`checkin: false`、`groups: false`、`usage: false`。
  配置 `routing.access.workbuddy2api.params`：`baseUrl`、`apiKeyFile` 或 `apiKeyEnv`（hub 网关密钥，不出后端）、
  `hubSettingsFile`（hub 的 `accounts/settings.json`）、`panelPasswordFile`（hub 面板密码文件，读积分包到期用；
  不配取 `hubSettingsFile` 同目录的 `credentials-local.txt`）、`channels`、`models`（**兜底启用名单**）。
  **积分到期**走 hub 面板口 `GET /accounts?realm=cn`（只读快照、**不打上游**；`POST /accounts/credits` 会触发
  hub 全池刷新，禁止拿它轮询）：登录换 `X-Panel-Token`、令牌缓存 + 401 重登一次 + 登录失败 60 秒冷却；每号取
  `expiringSeconds` 与 `earliest_expiring` 拼成契约 `usage`（`credits[].expireAt` = 读取时刻 + 剩余秒数），
  页面「积分到期」列、调度 `expiry` 排序与调度排名页账号子表共用这一份；面板密码读不到只少这一列，不影响选路。
  **WorkBuddy 账号池渠道的模型启用名单跟随 hub「模型目录」的勾选**：读 `hubSettingsFile` 的 `agent_models` 与 hub 目录取交集，
  hub 勾选改了 ≤60 秒自动跟上、Router 页不用手勾；设置文件读不到（没配 / 损坏 / 缺字段）才回落 `params.models`（空 = 全启用），
  codearts / raccoon 仍按 `params.models`。
  **模型条目字段与 hub `/v1/models` 对齐**：能力位按真实字段读（`supports_tool_calls` 复数、`supports_images`、
  `supports_reasoning`，`max_input_tokens` / `max_completion_tokens` 兜底），展示字段挂在 `model.meta.hub`
  （`credits` 消费倍率、思考档位默认值 / 可否关闭 / 是否总是推理、`temperature` / `top_p`、描述 / `vision_note`、
  `context_windows`、`vendor`）；管理台「模型目录」页按它展示「消费倍率与优惠」「思考档位」「默认采样参数」，
  缺值一律写「—」，不拿 0 冒充。**零网关写操作**。
- **magpie 接入（只读路由层）**：上游是本机 Magpie 网关（默认 18794），按 provider 分渠道（当前 `raccoon`）。
  账号从 `/v1/magpie/accounts?models=1` 读（拿 `pin` / `on` / `models`），出站带 `X-Magpie-Account: <pin>`
  锁到所选账号（替代 `acct-*` 组）；模型目录 = `/v1/models` + `plugin-providers.json` 全量（启用跟随
  `providers.json.models` 勾选）；余额 / 积分到期读 `/v1/magpie/quotas`（Credits 主窗口 + Daily pool aside）；
  用量上限读 `providers.json` 的 `accountCaps` / `accountWindowCaps` / `accountWindowAmounts`（映射成
  `limiterGroups` / `limiterStates`，Manager 页复用 Limiters.vue）；代理读 `providers.json` 的
  `accountProxies` / `proxy` → `meta.proxy`（账号页展示 + `egressScope` 出口锁，实际出站由 Magpie 走代理）。
  `providersFile` 默认 `Y:\00000-AI工具\magpie\config\providers.json`（服务账号的 `%APPDATA%` 不在管理员会话）；
  `routing.access.magpie.params` 另有 `baseUrl` / `providers` / `models` / `pluginProvidersFile` / `apiKeyFile` / `apiKeyEnv`。
  管理台 Magpie 的「核心运行 / 日志 / 任务与配额」三组全部直接复用 Agent2API 同款页面组件
  （`mp-accounts` / `mp-limiters` / `mp-overview` / `mp-models` / `acc-requests` / `mp-makeup` /
  `mp-makeuplogs` / `mp-balancepatrol` / `acc-tasks` / `mp-auto`，`VIEW_PROPS` 固定 `accessId: 'magpie'`）：
  账号与余额 / 限制器 / 模型数据走 `GET /api/router/access/state|models|limiters?access=magpie`
  （`server/src/accessView.js` 翻译接入层快照）；账与签到 / 每日签到 / 每日签到日志走
  `GET /api/router/access/brief?access=magpie`（`server/src/accessPages.js` 把接入层快照、`plugin-checkin.json`、
  `/v1/magpie/usage` 翻译成 Agent2API 同形）；余额巡检只读 `GET /api/router/access/overview?access=magpie`
  的额度快照；自动链路读 `GET /api/router/auto-rules?access=magpie`；`POST /api/router/access/refresh` 触发适配器 sync。
  适配器能力位 `singleAccount/catalog/balance: true`，`checkin/groups/usage: false`；
  **不写 Magpie 配置**，不接管签到 / 余额巡检调度（页面只读展示 Magpie 插件自己的签到结果与额度快照）。
- **workbuddy 接入（面板池入口，已停用）**：`routing.access.workbuddy` 配置保留、`enabled: false`；
  上游是面板 `/wbhub-router`（伪账号 `wbhub-pool`，选号在面板）。面板服务继续跑（DSH `/wbhub/v1` 与日报功能还在用）。
  新增接入要先在配置里写 `routing.access.<接入id> = { kind, enabled, params }` 再重启
  （`PUT /api/router/access` 只能改已存在接入的开关）；管理台「模型目录」页**只读**（启停按目录 `enabled` 展示），
  启用名单在来源侧维护（WorkBuddy 账号池渠道跟 hub 勾选；其它接入走 `PUT /api/router/access/models`，只收模型 id 数组）。
- **历史渠道别名**：`server/src/channelHistory.js` 的 `EXPLICIT_PROVIDER_ALIASES` 显式登记「渠道换了归属」的迁移
  （当前：`custom-4d3e7712d39c → workbuddy::wbhub`，WorkBuddy 从网关自定义提供商改接成独立接入）；
  读侧 `resolveProviderAliases` 只在目标存活时归并，渠道排序表按同一张表归并（不做存活性判断）。
  原 `GET /api/router/workbuddy-models` 死接口已删。
- **配置**：`routing.access` 存接入开关与连接参数；`PUT /api/router/access` 只接受 `enabled` 布尔，
  地址 / 库路径 / 密码文件路径只能改配置文件；`GET/PUT /api/router/config` 的 access 出口走
  `publicAccessOf` 的声明式白名单脱敏（上游说明 + 允许展示的参数；密钥只回配没配，路径与明文不出后端）；
  `PUT /api/router/config` 忽略前端带来的 access，避免覆写真配置。
- **启动**：`refreshAccessHub()` 每 5 秒合并一次（快照失败沿用上一份成功快照），账号同步回调也触发一次；
  `syncAccesses()` 开机跑一轮、之后按 `zcode2api.syncIntervalSec`（默认 30 秒）递归调度。
- **对外模型**：仍是单一聚合 id；hub 一个候选都没有时 `/v1/models` 返回空清单，避免客户端拿到模型后全 429。
- **流水带接入维度**：请求流水与换号流水每行记 `accessId`（从复合键剥出；旧裸键留空，页面按 Agent2API 兜底），
  管理台「请求流水 / 实时状态 / 换号监控」按接入筛选、非 Agent2API 的行带接入徽标；
  「权重来源」（原「路由判定」）页读跨接入目录 `GET /api/router/catalog`，带接入徽标。
- **渠道标签按复合键**：`GET /api/router/access/channels` 只读返回各接入渠道（复合键 + 标签 + 族键），
  前端 `useChannelMeta` 的标签表按复合键存取 —— 两家接入同名渠道（`agent2api::zcode` / `zcode2api::zcode`）
  不会串成同一家的标签；`providerLabel(provider, { withAccess: false })` 给自带徽标的页面用。
- **账号名补齐**：`/api/router/status` 与 `/api/router/locks` 的账号名先查网关账号表，
  查不到的再查接入层合并视图（zcode2api 的号只在那边有），每次请求现建表、不缓存。
- **各接入独立成账**：Agent2API 读网关 `requests` 折进 `agent2api_usage_daily / _row`（`ledger.js` / `requestArchive.js`）；
  zcode2api 读它自己的 `usage_log` 折进 `zcode2api_usage_daily / _row`（`ledgerZcode2api.js`，每 10 分钟一轮，
  成功 = `status='success'`，无计价不出成本，历史日行只增不减）。`/api/router/ledger*` 用 `?access=zcode2api` 分流，
  缺省仍是 Agent2API（面板转发不带参数，行为不变）。渠道排序表收所有接入的渠道：非 Agent2API 的以复合键入表。
- **总览各看各的**：路由中心默认首页是「运行监控」，一屏三段自上而下（`web/src/views/RouterOverview.vue` 外壳 +
  `web/src/components/ro/` 四段组件）：① 今日用量（请求量 + 分钟走势、Token 与成功率、失败构成）；
  ② 实时链路（会话 → 请求 → 尝试 → 结果的横向流水线，四列同时可见，按 `requestId` 串起一次请求内的多次尝试）；
  ③ 今日签到（进度 / 待签 / 下一轮）；链路下方一条诊断带常驻平铺，六块排 3 × 2：
  渠道热力 / 惩罚与冷却 / 选路决策 / 实测表现 / 渠道成功率（卡头带今日响应时间平均·最快·最慢）/ 换号原因。
  状态带一行读数：Router 运行时长、接入健康、处理中、排队、**可用渠道 `X / Y`（另候选 N）**、惩罚状态；
  可用渠道来自 `GET /api/router/availability`（调度器探测，与选路同一套门卫；掉到 0 转红），
  掉到不足三成标黄。接入健康与告警并入顶部状态带，告警点开是页内抽屉。
  数据来自 `GET /api/router/monitor`（今日统计、分钟桶、Top、换号原因与账号对）、
  `GET /api/router/availability`、`GET /api/router/makeup/status`（签到）、
  `GET /api/router/overview-router`（接入健康与规模）；列表分页、首页不出滚动条。
  **版面配比是量出来的**：诊断带 `.ro-bottom` 固定 260px（6 卡 3×2，每卡约 124px）；
  右栏 344px 只放四块（请求量 / Token+成功率 / 失败构成），响应时间与 Top 榜不塞右栏
  （实测塞进去会溢出 40~190px 并露出滚动条）。
  Agent2API 的签到 / 消耗 / 报表在它自己的「账与签到」页（`a2a-overview`，读 `overview-brief`）；zcode2api 的用量
  在它自己的接入总览页（`GET /api/router/access/zcode2api/brief`）。变更记录是 Agent2API 网关同步事件，挂在 Agent2API 的运行日志下。
  每家接入另有自己的「请求日志」页（`acc-requests`：复用 `Requests.vue` 并锁死当前接入，只出这家自己的流水）；
  路由中心「请求流水」（`requests`）不变，仍是全部接入 + 手动接入筛选。
- **失败分级按接入隔离**：`classifyFailure` 带 `accessId`（缺省 agent2api）；网关自身 Key 失效、503 `route_empty`、
  网关限制器拦下、渠道专属规则表（`matchProviderRule` 也带 `accessId`，规则可声明 `access`）只对 agent2api 生效，
  别的接入走自己的 `classifyError`；通用 HTTP 分级对所有接入一致。
- **知识库是公共的**：渠道来源 / 官方性 / 精度档按**裸渠道 id** 查 `shared/*Meta`，所有接入共用 ——
  zcode2api 反代的就是智谱官方客户端，它的 `zcode` 渠道照吃知识库的 `zcode` 条目（判定官转）。
  实测健康分也按真渠道 id 记；没定价的接入参考价是 null（页面写「未定价」）。
- **跨接入模型目录**：`GET /api/router/catalog` 只读返回接入层合并视图的 `providers`（渠道 × 模型，每行带 `accessId` /
  复合键 `provider` / 裸 `channelId`）与 `pools`（成员带裸 `poolKey` / `catalogState` / `accountCount`）。
  公共知识库页面（能力补录 / 模型归类 / 排行榜补录 / 权重来源 / AIHOT 在池高亮）都读它。
  **口径**：展示用复合键，查知识库与存配置一律用裸渠道 id —— 复合键写进 `visionEnabledProviders` /
  `contextLimits` / `modelAliases` 不报错但静默失效，还会被「失效归类清理」按裸目录比对当垃圾删掉。
  写回网关的「移出池」只对 Agent2API 的行开放（其它接入的池归它自己管），且传裸 `channelId` + 裸 `poolKey`。
- **能力补录跨接入**：`/api/router/vision` 遍历 `accessHub.getPools()`（成员 `provider` 已是复合键，不再硬拼
  `agent2api::`）；运行时惩罚按**族键**查（`familyKeyOf(provider, currentFamilyMap())`），人工名单与 `contextLimits`
  按**裸渠道 id** 查；出参每行带 `accessId` / `provider`（复合）/ `channelId`（裸）。
- **任务按接入**：任务行带 `accessId`（路由级为 null）/ `scope`（`access` | `router`）/ `key`（`接入id::任务名`，
  路由级 `router::任务名`）/ `manual`（false = 没有「立即跑」入口）。手动触发 `POST /api/router/tasks/run` 认 `key`
  （老调用方传 `label` 仍兼容；多家同名任务必须传 key）；失败台账 `router_task_fail` 加 `access_id` 列
  （历史 NULL 行读数时按 Agent2API 兜底，不回写）；`GET /api/router/task-fails?access=` 按接入过滤。
  原来没上报的后台作业现在都有任务行：接入拓扑合并、逐接入同步、网关签到守卫、每日签到、保留积分轮换、
  实测健康分、外部并发闸刷新、失败台账清理（排队节拍器不算任务：常驻节拍、没有成败语义）。
- **失败规则按接入**：规则表每条带 `access`（`agent2api` / `zcode2api` / `*` 通配，通配必须排在数组末尾）；
  `matchProviderRule` 先按数组顺序找本接入专属、都没命中再找通配。zcode2api 原先写在适配器 `classifyError` 里的
  两条已搬进规则表（两套真源合一），适配器只留规则表表达不了的补充。`GET /api/router/locks/rules?access=` 按接入出规则目录。
  **失败时长不按接入拆**：`shared/failureDurations.js` 与 routing 里的可配时长全局一份，语义差异用规则表里的固定值表达。
- **管理层按接入动态生成**：`GET /api/router/access` 除两家具名读数外回 `list`（来自 `accessHub.accessInfo()`：
  id / kind / label / enabled / capabilities / health / syncedAt / issues / error / scale）与 `revision`；
  侧栏业务块按 `list` 生成（**只列 enabled=true 的接入**，停用的不进菜单，重开走「接入登记」页），没专属模板的接入走通用模板：
  核心运行（账号与额度）、模型与配置（模型档位 / 模型目录 / 接入参数）、日志（请求日志 / 定时任务日志）、
  定时任务、失败规则（数据来自 `GET /api/router/access/accounts?access=` 与 `/api/router/catalog`）。
  调度层的实时状态 / 锁与冷却 / 换号监控 / 调度排名只在路由中心看（页面带接入筛选）；
  `acc-tasklogs` 复用 `TaskLogs.vue`，靠 `accessId` prop 锁死当前接入（隐藏接入切换、接口按接入过滤）。
  每家接入的左栏第一项固定是账号页；「接入总览」不在左栏（页面与深链保留，页面头右上角给入口，
  那页放着接入启停开关）。模型档位页（`AccessTiers.vue`，`z2a-tiers` / `acc-tiers`）只读：
  档位按能力自动算（`groupReconciler.maxTierOf` 同口径），人工指定档位只在 Agent2API「能力档位」页可改。
  **通用页的视觉口径**：页首是「一行摘要 + 可展开的口径说明」（`ax-intro-line` + `ax-notes`），
  概览数字走指标卡（`ax-metrics` / `ax-metric`），不再用胶囊式 KPI；卡头挂 `AccessChip` 徽标，不摆裸接入 id。
  **页面一律写全称**：模型写原始 id（不砍成 dp / mm）、渠道写标签表里的渠道全称、时间写完整年月日、
  思考档位写中文名（off / low / high / max → 关闭 / 低 / 高 / 最高）；裸 id 只在悬停 title 里给。
  **通用组件要靠 `GENERIC_ACCESS_VIEW_IDS` 才会拿到 `accessId` prop**：新加的通用页 id 漏进这个集合，
  页面会以空 accessId 渲染成「接入「」没有登记」。
  「接入登记」页在路由中心·参考与系统（只读 + 开关，不做新增表单）。
- **地址栏深链带业务**：`#<业务key>/<页面id>`（例：`#workbuddy/acc-models`、`#agent2api/a2a-home`、`#route/requests`）；
  旧的单段写法（`#requests` / `#acc-models`）继续兼容（业务按页面归属推导，通用页落在当前业务）。
- **仓库入口按接入**：左下角「仓库入口」与「接入登记」页的「上游仓库」列都读 `web/src/accessRepos.js`；
  没登记的接入只给 Router 仓库，不猜上游地址。
- **菜单归属**：公共知识库六页（规格档位 / 权重来源 / AIHOT模型排行榜 / 能力补录 / 模型归类 / 排行榜补录）在路由中心的
  「模型知识库」族；Agent2API 的「模型配置中心」只留写网关 / 读网关路由组的四页（能力档位 / 模型网关通道 / 模型池成员 /
  渠道族）；定时任务与失败日志在路由中心（按接入分块），每家接入另有只看自己那摊的「定时任务」「失败规则」页。
  通用接入总览组件（`AccessOverview.vue`）已删，被各家自己的接入总览取代。
- **加接入只写适配器 + 配置**：类型 → 适配器工厂登记在 `access/registry.js`；`index.js` 按 `routing.access` 里配的接入逐个建，
  类型没登记或建失败只记日志跳过；`contract.js` 不再枚举 kind。`normalizeAccess` 不丢未知键（其它接入只认 `kind` / `enabled` / `params`）。
- **参数页只认白名单声明**（`server/src/accessPublic.js`）：每家接入声明 `upstream`（上游名称与入口说明）、
  `fields`（允许展示的参数键，顺序即页面顺序）与 `ACCESS_CHANNEL_LABELS`（渠道 id → 渠道全称），
  `publicAccessOf` 按声明下发；
  白名单外的键一律不出，密钥类只回 `configured`（配没配），路径与明文不出后端；
  没声明的接入仍只回 `enabled + kind`，管理台参数页会提示「还没登记上游说明」。
  所有接入共用 `AccessGenericParams.vue` 一页（zcode2api 的 `z2a-settings` 深链也落这页，旧顶层字段保留兼容）。

### 1.10 条目级熔断与自动停用

一条必挂的模型（上游对它没额度 / 不给用）每次被选中都会走通用罚则「锁号 + 退避整条渠道」，
同渠道里能用的其它模型被一起罚下场 —— 渠道等于报废。失败落地前统一过一道条目级熔断
（`server/src/entryFuse.js`，`proxy.js` 的 `applyFailureDecision` 开头）：

- **只认上游明确拒绝**：`rateLimit` / `quota` / `upstreamBusy` / `upstreamRefused`；5xx、超时、网络、
  客户端参数错、凭证类、号 × 模型权限不算（换号 / 换渠道就够，不是「这个模型不能使」）；
- **第 1 级（条目熔断）**：同一「渠道 × 模型」窗口（6 小时）内被拒满 3 次且涉及 ≥ 2 个不同账号
  → 只排除该条目 1 小时：不锁号、不退避渠道、不计 429 升级；到期自动恢复；
  该渠道没有别的可用条目时不触发（照旧罚整条渠道，否则整条渠道静默停摆）；
- **第 2 级（自动停用）**：24 小时内熔断 ≥ 3 次且首次熔断距今 ≥ 6 小时，或窗口内命中 ≥ 10 次、
  涉及 ≥ 3 个账号且首末命中跨度 ≥ 2 小时 → 写进 Router 自己的停用名单（MySQL `router_model_disable`），
  调度器门卫链末尾按 `routerDisabled` 拒绝，人工恢复前一直不选；
- **只停 Router 自己的选路**：不写网关模型启停（误判可一键恢复，也不扩网关写入口）；
- 计数纯内存、重启清零；被排除状态仍走 `channelState.excludeModel`（Redis `mexcl` 写穿）；
  停用事件写失败台账（`router_task_fail`，任务名「条目自动停用」）→ 总览告警抽屉可见；
- 管理入口：`GET /api/router/model-disable`（名单 + 观察中计数）、`POST /api/router/model-disable/restore`；
  页面在「换号规则与失败 → 渠道专属失败」（名单 + 一键恢复 + 熔断口径）；
- 阈值与时长在 `shared/failureDurations.js` 的 `ENTRY_FUSE_POLICY`（唯一真源，前后端同读）。

### 1.11 余额巡检（Router 接管余额查询节奏）

网关自己的自动余额查询按账号 `usageQuery.interval` 到点就查，同一批添加的号会在同一秒
一起到期（2026-12-15 21:42:36 六个 AutoClaw 号同秒刷新后被上游判违规封禁）。余额查询改由
Router 按渠道排节拍，关掉网关自己的自动查询（`server/src/balancePatrol.js`）：

- **一套逻辑（每号一个下次时刻）**：每个号记 `at`（上次查询开始时刻）与 `nextAt`（下次查询时刻），
  每一拍挑**到期最久**的那一个号查掉（`server/src/balancePatrol.js`）。没有渠道级游标、没有
  「活跃号水位」两套状态；页面「活跃号 / 默认轮转」两套卡片只是同一份 `nextAt` 按档位分组的视图。
  · **活跃号**：渠道当前被选中的单活跃号（`channelState.activeAccountId`），
  只有渠道近 5 分钟接过请求或有在途请求时才算活跃（`ACTIVE_WINDOW_MS`）；
  活跃号**不排定时器**：上次查它之后又有新请求（含在途请求）才走短档
  （`activeRangeSec`，默认 60–90 秒），查完没有新请求就降回长档、不补查；
  · **其它号**：按 `idleRangeSec`（默认 15–25 分钟）× 该组轮转号数排下一次，
  每号真实周期 = 间隔 × 轮转号数；**忙渠道（有在途请求）不挡其它号到期**，到期就查；
  · 每组可在 `providerRanges[键]` 覆盖 `{active:[min,max], idle:[min,max], skip:true}`（键先查组键、再回退族键）；
    `skip:true` = 这个分组不查余额：不排期、不查询、不占「立即巡检」名额、不计入全局下次巡检；
    写在组键只跳该分组（出口），写在族键跳整族（egress 模式下所有出口分组都跳过）；历史查询结果保留，
    恢复后按原记录继续排期；状态里渠道与账号行带 `skipped` / `skipReason`；
  · **没有登记余额查询方案的自定义渠道自动跳过**（`skipReason: 'unsupported'`）：整组账号的自定义渠道
    在网关 `GET /api/custom-providers` 里 `balanceScheme` 为空时，查余额必失败（网关回「该提供商没有
    登记余额查询方案」），巡检不排期、不查询、不占「立即巡检」名额；自定义渠道清单读不到时保守照查，
    补登记方案后自动恢复；页面归在「不查余额的分组」区并标「无余额查询方案」（无「恢复查询」按钮）；
- **分组口径（`balancePatrol.groupBy`）**：20 秒锁 / 轮转周期 / 新号错开 / 积压重排都以「组」为单位，
  组有两档口径：
  · `egress`（默认）：组 = 渠道族 + 出口代理（组键 `族键@host:port`）。上游风控认的是
    「同一上游 + 同一出口 IP + 短时间多个号」，按出口拆组才把这个单位拆细 ——
    不同出口各拿一把锁、各自轮转，每号周期也跟着变短；代价是组数变多、总查询量上升
    （当前 49 个号：16 组 → 30 组）。出口键取 `host:port`（不拿 label：label 可改可重名），
    直连归一成一桶、轮询出口（无固定 IP）与代理解析失败各单独一桶；
  · `family`（可选）：组 = 渠道族，同族共享一把锁与一份轮转周期（按出口拆组之前的口径）；
  覆盖键先查组键（`族@出口`），查不到回退族键 —— 只写渠道的老配置两种模式下都生效；
- **新号与积压**：同组第一次出现的号按网关顺序错开（第 i 个 = 现在 + i × 轮转间隔），
  一批新号不会同秒打上游；同组过期超过一个轮转间隔的号超过一个时，启动首拍按间隔重排，
  避免停机后连环补查；
- **全局 gap**：任意两次查询之间随机等 `gapRangeSec`（默认 15–30 秒），避免跨组撞同一秒；
  一次只发一个查询（串行），失败记一笔、该号按间隔顺延，不重打；
- **渠道锁（组锁）**：同一组内任意两次查询至少间隔 20 秒（`CHANNEL_QUERY_LOCK_MS`），
  短档与长档共用，手动「立即巡检」与定时 tick 撞上、或手动连点都不会在 20 秒内换另一个号再查；
  锁时刻随上次查询结束时刻落盘，重启后依然生效；egress 模式下「组」= 渠道 + 出口，
  不同出口之间只靠全局 gap（15–30 秒）错开；
- **互斥（硬）**：巡检与网关自动查询不能同时开。保存配置 `enabled=true` 时先读网关账号清单，
  任一**账号**（**含已禁用号** —— 网关心跳不看 `enabled`）`usageQuery.enabled=true`
  （或整个 `usageQuery` 缺失 = 网关缺省 60 秒自动查）就 409 拒绝并给名单；
  运行期每一拍开跑前再核一次（账号清单 30 秒缓存），发现被重新打开（新号入库缺省就是开的）
  **自动批量写 `usageQuery.enabled=false`（写后回读核对）后继续巡检**；写不掉才暂停并记台账、
  页面红条（失败后一分钟内不重复写网关）；
- **关自动查询**：`POST /api/router/balance-patrol/gateway/off` → 网关
  `POST /api/accounts/batch`（`action: usageQuery`，只改这一字段）批量置 `{enabled:false}`
  （覆盖全部账号，含已禁用号），写后回读核对；
- **查询接口**：`GET /api/accounts/usage?id=<id>`（网关手动查询路径，会写网关 usage 记录并重置
  自动轮询的到期计时；撞 401 时网关内部仍自动续期一次，绕不开）；
- **进度落盘**：`server/data/balance-patrol.json`（每号 `at` / `nextAt` / 上次档位 + 渠道锁与
  最近结果），重启续跑；读数仍走网关 usage 快照，Router 的余额闸与页面展示不变；
- **管理**：路由中心「余额巡检」页（活跃号 / 默认轮转两套卡片 + 活跃号间隔 + 账号下次查询 +
  关闭网关自动查询 + 「分组方式」切换按渠道 / 按渠道 + 出口；卡片与账号表按全站渠道排序表
  `providerRank` 排，同渠道多出口按出口键（直连最前）；分组卡「单独设置」里可开「不查余额」，
  开了的分组移进「不查余额的分组」区（可恢复查询，保存改动后生效），账号表打「不查余额」标签并可按它筛选）；
  定时任务行 `router::余额巡检`
  （可立即跑，失败进 `router_task_fail`）；接口
  `GET/PUT /api/router/balance-patrol`、`POST /api/router/balance-patrol/run`、
  `GET /api/router/balance-patrol/gateway`、`POST /api/router/balance-patrol/gateway/off`。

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
| 前端构建 | `cd web && npm run build` | 先重新生成 `CHANGELOG.md`（有变化要随代码一起提交），产物进 `web/dist`；后端不用重启 |
| 查库 | DBX（连接 `日报面板-MySQL`，库 `daily_panel`） | 只读排查看 `router_*` 表；写库走管理台 |
| 查接口 | `xh http://127.0.0.1:18796/healthz` | JSON 用 `jq`；别用 curl 手拼 |
| 查代码 | codegraph（`.codegraph/` 索引） | 先 explore 再改 |
| 服务托管 | NSSM `D:\tools\nssm-2.24-master\win64\nssm.exe` | 不在 PATH，写全路径 |

代码落点：

- `server/src/index.js`：Fastify、静态托管、管理 API、队列与指标启动
- `server/src/proxy.js`：`/v1/models`、`/v1/chat/completions`、失败决策落地
- `server/src/scheduler.js`：选渠道 / 选号 / 排序键（纯逻辑）；`select({ probe: true })` 是只读探测模式
  （同一套门卫，但不推进游标、不选活跃号、不写锁，一条没中时也回原因而不回 null），供
  `GET /api/router/availability` 与大屏「可用渠道」格用
- `server/src/availabilityRows.js`：可用渠道逐族表（把探测结果摊成「一族一行」：可用 / 候选 / 不可用 +
  原因码；纯函数，口径与 `available` / `total` 同源）
- `server/src/registry.js`：池组与账号拓扑、单号组对账、对外模型清单
- `server/src/poolMaintenance.js`：池自动维护纯逻辑（挑自动加模型的候选、清失效归类）
- `server/src/groupReconciler.js`：单号组建 / 改 / 清
- `server/src/channelState.js` + `statePersistence.js`：活跃号 / 处理中 / 锁 / 冷却 / 图片能力屏蔽 + Redis 写穿恢复
- `server/src/failurePolicy.js`：失败分级与重试预算（含图片能力失败 visionUnsupported、渠道参数/上下文不兼容 channelIncompatible、号×模型不可用 modelRestricted——按错误码判、不限状态码，排除「账号 × 模型」组合，不锁整号；重试预算本单第一次重试不受限）
- `server/src/requestFeatures.js`：请求特征（带图识别，content part 类型判定）
- `server/src/checkinMakeup.js`：每日签到三轮（主轮全天错峰 / 复检捡漏 / 晚场补 Trae：名单 / 排除渠道过滤 / 错峰排期 / 单号签到 / 重试 / 当天进度）
- `server/src/gatewayReserve.js`：保留积分（配置校验 / 每日取值 / 限制器整组合并 / 逐号轮换与回读 / 当天进度）
- `server/src/iterLog.js`：更新日志（只读解析仓库根 `CHANGELOG.md`：版本段 / 小节 / 条目 / 格式问题带行号；按文件修改时间自动重载）
- `scripts/gen-changelog.mjs`：更新日志生成器（`git log` 按日期分组成版本段、段内分「新功能 / 修复 / 其他」小节、全量重写 `CHANGELOG.md`、幂等；只改了 `CHANGELOG.md` 的记账提交不收录；归类先认提交前缀再按关键词表兜底；`web` 的 `npm run build` 先跑一次）
- `server/src/updateCheck.js`：上游更新检测（`git ls-remote` + `merge-base`，给其他部署实例提示拉代码）
- `server/src/gatewayUpdate.js`：网关版本检测（只读网关 `/api/update/status`，有新版本时顶栏提示）
- `server/src/externalInflight.js`：外部并发闸（后台刷新上游入口处理中读数 / 选路同步预检 / 被拒升级计数，见 1.8）
- `server/src/gatewayDb.js`：网关 SQLite 只读入口（`withDb` / 生产口径 SQL 片段 / 汇率与折算 / 聚合速度）
- `server/src/ledger.js`：消耗账本（每小时第 8 分同步 / 月折叠 / `ledgerBrief` 小账读数 / 汇总视图）
- `server/src/ledgerZcode2api.js`：zcode2api 自己那本账（读它的 `usage_log` / 每 10 分钟 / 无计价 / `brief` `monthly` `requests`）
- `server/src/access/registry.js`：接入类型 → 适配器工厂登记表（加一个独立反代只在这里加一行 + 写适配器 + 写配置）
- `server/src/access/workbuddy/index.js`：WorkBuddy 面板接入适配器（已停用；上游面板 `/wbhub-router`，伪账号 `wbhub-pool`）
- `server/src/access/workbuddy2api/index.js`：WorkBuddy 直连 hub 适配器（真实账号选路；定址口 `/u/<ref>/v1`，`wb` 用裸 uid；账号清单 `pool-accounts`；积分到期读 hub 面板口 `/accounts`）
- `server/src/requestArchive.js`：明细归档（每 10 分钟搬瘦字段 / 每天 04:10 折叠 / 请求日志分页与合计）
- `server/src/channelRank.js`：渠道排序表（按账本累计调用编 `sort_no`，所有页面渠道先后只认它；非 Agent2API 渠道以复合键入表）
- `server/src/channelHistory.js`：历史渠道别名（已删除的历史 id 在读数时并到当前存活 id，排序 / 累计 / Top 提供商共用；`EXPLICIT_PROVIDER_ALIASES` 登记渠道换归属的显式迁移）
- `server/src/entryFuse.js`：条目级熔断计数（纯内存 / 两级阈值 / 护栏 / 快照；失败落地前由 `proxy.js` 调 `note`）
- `server/src/modelDisableStore.js`：Router 自动停用名单（MySQL `router_model_disable` + 内存缓存；调度器同步读、页面一键恢复）
- `shared/`：模型元数据、渠道元数据（含渠道简称 `shortLabelOf`）、签到范围排除判定（`checkinScope.js`，前后端同一份）、换号原因文案、积分 / 额度到期判据（`creditExpiry.js`，账号页「积分到期」列与调度器「到期优先」共用同一份）
- `web/src/views/`：管理台页面。三套菜单：顶部子系统（路由中心 / 各接入，按 `/api/router/access` 的 `list` 动态生成）→ 左侧入口（常用页 + 族入口）→ **第三套菜单在内容区里**（页面头下面的族导航卡片：分组色点 + 条数 + 搜索）。族入口（策略与设置 / 日志与诊断 / 模型知识库 / 模型与能力 / 运行日志）带图标与条数、无箭头，点进去直接到该族第一个页面；卡片只压页面主体、不动页面头，所有族同一套样式。页面头压成一行（面包屑 · 标题 · 说明，说明省略号 + 悬停全文）；脱敏开关在全局顶栏右上角；仓库入口与上游网关状态在左栏左下角（状态按业务区分）。设置族 SETTING_TABS 四组（调度参数 / 调度规则 / 换号规则与失败 / 参考与系统）；换号规则拆五环总览 + 定需求 / 渠道候选 / 挑模型排序 / 定号换号 / 失败重试 + 渠道专属失败；模型配置中心 MODEL_STD_TABS 分子页。页面 id 与 hash 深链保持稳定，菜单定义见 `web/src/App.vue` 的 `NAV_COMMON` / `NAV_SUBMENUS`；
  「模型档位」（id mapping）= 加模型的唯一写入口，id 与组件不变）
- `web/src/views/Ranking.vue`：调度排名明细 / 跨渠道冠军。每行「可选账号」可展开账号子表：按 `routing.accountPickMode` 排好的挑选顺序、当前活跃号、可选 / 不可选原因、凭证到期、积分到期、余额；数据来自 `GET /api/router/ranking` 的 `accountRows`（与调度器同一批门卫，游标只读不推进），只读快照。
- **版面基线**（`web/src/styles.css` 末尾）：全站滚动条统一细条；表格内边距 / 字号由全局基线收一档（`.main .main-content table th/td`），
  各页列宽一律写百分比（宽屏不拉长空白带、窄屏不出横条）；「锁一屏」的页（`fit-page`）卡片按内容高度收、不撑满整屏；
  普通页页面头固定、滚动交给 `.main-body`（滚动条不贴窗口边）。改列宽先看这两条，别再写死像素。

## 四、数据真源

| 数据 | 位置 | 谁写 | 说明 |
|---|---|---|---|
| 路由策略 | MySQL `router_setting` / `router_tier` / `router_model_tier` / `router_meta` / `router_task_fail` | 管理台（routingStore） | 唯一真源；首启建表 + config.json 灌种子；保存全量重写 + 版本锁（409）；库不可用降级本地文件、代理照跑、保存 503 |
| 自动停用名单 | MySQL `router_model_disable`（provider / model / reason / hits / accounts / trips / disabled_at）+ 进程内缓存 | `modelDisableStore.js`（条目熔断第 2 级自动写；管理台人工恢复） | 只停 Router 自己的选路，**不写网关模型启停**；读路径同步走缓存（启动 `init` 全量载入，库不可用退化成纯内存）；调度器门卫链末尾按 `routerDisabled` 拒绝 |
| 渠道排序 | MySQL `router_channel_order`（provider / requests / tokens / sort_no / updated_at） | registry 的「渠道排序」任务（30 分钟一轮） | 渠道**展示**排序的唯一真源：按消耗账本累计调用从多到少编 `sort_no`；账本读不到沿用上一份；总览卡片 / 账号页 / 模型清单 / 保留积分 / 日报管家账号页都读它。调度排名页与调度器选路**不读它**——那两处按「尝试顺序」（本单可服务条目的最小规格档）口径排，见 1.2 |
| 惩罚状态 | Redis `a2a:router:*`（cool / chan / strike / feat / mexcl / amexcl / novis / ctxcap） | channelState 写穿 | 值存绝对时间戳；启动只恢复 `until > now`；Redis 挂 → 纯内存照跑；`novis` = 图片能力屏蔽（只挡带图请求），`ctxcap` = 上下文上限（只挡超限请求），`amexcl` = 号×模型排除（号×模型不可用，如豆包工作 doubaowork_model_restricted、Trae 的 account_model_unavailable、百度搭子 model_access_denied：不锁整号，只挡该号在该模型上的服务；按错误码判、不限状态码） |
| 请求流水 | `server/data/requests-YYYYMMDD.jsonl` | proxy | 每行一次尝试，含路由决策；7 天滚动；启动预热当天（不够再昨天）尾部进内存环 |
| 换号流水 | `server/data/switches-YYYYMMDD.jsonl` | channelState | 换自谁 / 换到谁 / 原因 / 候选快照；7 天滚动；启动预热当天（不够再昨天）尾部进内存环 |
| 实测指标快照 | `server/data/metrics-snapshot.json` | channelMetrics | 每轮增量后落一份（条目含输出窗口 + 增量游标 `lastRowId`）；启动先恢复、之后按游标续读（不回看同一批行，样本不重复计）；只带 24 小时内的条目，坏快照 / 缺游标 / 没游标时回落原来的 1 小时回看 |
| 补签进度 | `server/data/checkin-makeup.json` | checkinMakeup | 当天两轮的名单与逐号结果（`rounds` 分账）；跨天重置；重启按网关名单续跑 |
| 保留积分进度 | `server/data/gateway-reserve.json` | gatewayReserve | 当天逐号结果 + 上一次的取值（用于「每天不同」校正）；跨天覆盖；重启不丢当天结果 |
| 更新日志 | 仓库根 `CHANGELOG.md`（入 git） | `scripts/gen-changelog.mjs`（构建时生成） | 按日期分组成版本段、段内分「新功能 / 修复 / 其他」小节、每条提交一行；只改了 `CHANGELOG.md` 的记账提交不收录；版本号按时间正序编，主版本由脚本分界常量决定；Router 只读解析，不写库 |
| 消耗账本 | MySQL `agent2api_usage_daily`（period=day / month 两层）+ `agent2api_state` 的 `ledger_last_sync` | ledger | 每小时第 8 分读网关 `requests` 日聚合折叠；历史日行只增不减（网关清库不缩小账本）；两个月前日行压成月行；`cost_cny` 按同步当时 `routing.usdCny` 折算冻结 |
| 明细归档 | MySQL `agent2api_usage_row`（瘦字段，留 3 天）+ `agent2api_state` 的 `archive_watermark` / `archive_last_sync` | requestArchive | 每 10 分钟按 `row_id` 水位增量搬运 + 回扫最近 30 分钟；每天 04:10 折进日汇总后删明细；请求日志页从这里出 |
| zcode2api 消耗账本 | MySQL `zcode2api_usage_daily`（period=day / month 两层）+ `agent2api_state` 的 `ledger_zcode2api_last_sync` | ledgerZcode2api | 每 10 分钟读 zcode2api 自己的 `usage_log` 折叠；成功 = `status='success'`；无计价不出成本；历史日行只增不减 |
| zcode2api 明细 | MySQL `zcode2api_usage_row`（留 3 天） | ledgerZcode2api | 按 `usage_log.id` 水位增量搬；过期直接删（日聚合已落账，不用再折） |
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

### 5.5 项目级技能（ZCode 只扫 `.zcode/skills`）

仓库根 `skills/<名字>/SKILL.md` 是**内容真源**（跟项目一起提交）；ZCode 运行时**只扫 `.zcode/skills/`**，
所以本机要有 `.zcode/skills/<名字>` 指向 `skills/<名字>` 的 **Junction**（本机映射，不入库，`.gitignore` 已排除）。

没有这个映射，skill 装了也不会被 ZCode 发现（`Skill("<名字>")` 报 Unknown skill）。
当前项目级技能：

| 技能 | 干什么 | 怎么跑 |
|---|---|---|
| `router-rule-audit` | 失败规则定期审计：查「惩罚/暂停太保守」与「还有没有没写惩罚或重试的错误」，逐条核对时长真源 / 规则表 / 现行配置值 / 近 7 天流水 | `node skills/router-rule-audit/scripts/audit.mjs`（只读，不碰任何写接口） |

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
   **对 zcode2api 只写三类**：建 `a2a-acct-*` 分组、建 `a2a-acct-*` 专用 key、把账号 `group_id` 移到该组
   （带 `expected_group_id` 乐观锁）；不写它的 SQLite、不碰 `status` / `label`、不调账号启停接口。
4. **转发 `model` 必须是 `acct-*` 单号组 id**（Agent2API 接入）或该接入解析出的真实模型 id（zcode2api 接入）：
   Agent2API 写错会静默回落全局路由、跨 provider 换号；zcode2api 用单号 key + 真实模型 id，不能拿复合键当 model。
5. **渠道约束**：每渠道单活跃号、处理中不超过 `maxInFlightPerChannel`（默认 2）、换号锁互斥、不做时间轮换；换号只在失效 / 冷却 / 停用 / 模型不支持 / 手动时发生。**渠道级约束按「渠道族」生效**（见 1.7）：同一家上游的多个插件条目共享单活跃号 / 处理中 / 冷却 / 换号锁 / 条目级惩罚。
6. **配置只走 routingStore**：保存是全量重写 + 版本乐观锁；不绕过它直接改表或热改 config.json；`server/config.json` 只做启动引导与首灌种子。
7. **不入库**：`server/config.json`（含 MySQL / Redis 密码）、`server/data/`、`memory-ai/`、`web/dist/`、`node_modules/`、`.codegraph/`。
8. **不碰上游本体**：不重构、不修改 Agent2API 网关源码 / 配置 / 插件；它的问题按 `D:\tools\Agent2API\AGENTS.md` 的排障规矩来。
9. **共享 Redis 只碰 `a2a:router:` 前缀**：禁止 `FLUSHALL`、`KEYS *`；别的系统清库只影响重启恢复，不影响运行期。
10. **面板边界**：消耗账本（`agent2api_usage_daily` / `agent2api_usage_row` / `agent2api_state` 的 ledger、archive 键）归 Router 写、面板只读转发；除此之外 Router 不写面板的表（`agent2api_state` 的 pick / last_apply / last_catalog 仍归面板）。为 Router 改面板属跨项目改动，另案确认。
11. **禁止直连生产 `acct-*` 组做探测 / 模拟请求**：绕过 Router 直连会让同渠道多个号在几分钟内先后活跃，
   正是上游风控要抓的模式。任何探测只能用隔离实例（`AGENT2API_PROXY_HOME` 临时目录 + 临时端口 + 专用测试号），
   或先经架构师明确同意；探测请求也要逐条串行、同账号限频。
12. **Phanthy Code 禁止反代**：官方严查封号、封号面大，**不能反代**；`phanthy-serve`（14097）/`phanthy-bridge`（11001）两个 NSSM 服务已停用并禁用自启，phanthy 接入保持停用，不得重新启用或把 phanthy 加进路由组 / 反代链路。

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

最后修改：2026-12-23