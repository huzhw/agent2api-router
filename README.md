# Agent2API Router

独立的 Agent2API 路由服务（前后端分离，浏览器管理台）。

当前版本：**第二层：单账号路由 + 请求透传 + 配置入库** —— 从模型池里按「渠道 → 账号 → 规格 → 模型」
挑一个单账号通道转发请求；管理台可看状态、改参数、改规格、核对通道。
路由策略配置存 MySQL；网关账号 / 模型目录只读；池组成员名单可加 / 移出模型
（模型档位页「加模型 / 移出」，写网关池组并自动补建 / 清理单号组）；对账页可一键清理多余单号组。

## 目录

- `server/`：Node 22 + Fastify 后端（端口 18796），读网关 `127.0.0.1:18795`
- `web/`：Vue 3 + Naive UI + Vite 前端，构建产物由后端静态托管
- `docs/`：设计方案文档
- `shared/`：前后端共用的模型元数据 / 渠道元数据 / 换号原因文案

## 本地运行

```bash
# 后端
cd server
npm install --registry=https://registry.npmmirror.com
node src/index.js

# 前端（开发）
cd web
npm install --registry=https://registry.npmmirror.com
npm run build   # 产物进 web/dist，由后端托管
```

浏览器打开：http://127.0.0.1:18796

## 管理台

- 日常：总览 / 实时状态 / 请求流水 / 换号记录 / 账号明细 / 模型目录
- 配置：运行参数 / 规格档位 / 模型档位 / 模型能力 / 模型排序 / 路由规则 / 换号规则 / 渠道客户端
- 维护：通道对账 / 定时任务 / 每日补签 / 服务设置
- 另有「模型池成员」页（`#/pools`，开发用只读，菜单不挂）

## 与网关的分工

网关（Agent2API）自己做了组内选号、错误分级、冷却、熔断、退避、能力位过滤与流式空闲保护。
Router 只做它做不了的：

- 跨渠道选择（能力分 → 实测健康分 → 官方性 → 成本 → 渠道顺位）
- 每渠道同时只用一个账号（渠道并发上限 + 单活跃号 + 换号锁）
- 首字超时中断并换渠道
- 没有渠道时的先进先出排队
- 实测健康分（只读网关请求流水算 EWMA）与跨渠道成本比价

两条硬约束：请求的 `model` 必须等于单号组 id（`acct-*`），否则网关会回落全局路由；
Router 对网关只写三类：`a2a-acct-*` 单账号通道（建 / 改 / 清多余）、
池组成员名单（加 / 移出模型，池组其他字段不动）、多余单号组清理（`group: null`）。

## 每日补签

网关自己的「定时补签」会把当天所有未签账号一次性批量打上游 —— 同渠道多个号落在同一秒，
上游按机器人行为处理（Trae 直接回「本日签到已暂停自动重试」）。因此网关补签轮已关
（签到条目的 `retryTime` 置空，主轮 `10:01–16:10` 区间随机照跑），改由 Router 补：

- 名单取网关 `GET /api/checkin-center`（网关已按「支持签到」过滤），只补今天没签上的号
- 执行走网关 `POST /api/accounts/checkin {id}` 单号接口，一次一个号、串行
- 错峰（架构师定的口径）：**同渠道两个号之间随机隔 30–60 分钟**（防风控的关键），
  排期按「每渠道各自记上次时刻」算 —— `trae → raccoon → trae` 这种穿插顺序同样守住；
  跨渠道背靠背打（0–10 秒），各上游互相看不见对方的请求
- 排到当天 23:30 还没轮到的号不再排，留给次日主轮
- 失败每个号最多重试 2 次；重试时刻取 max(重试等待 10 分钟, 同渠道间隔)
- 每天 16:30（北京时间）自动跑；管理台「每日补签」页可改时刻与间隔（同渠道按分钟输入，
  输入框旁实时换算），也能手动立即补签
- 当天进度落 `server/data/checkin-makeup.json`，重启后按网关名单续跑（已签上的不再打）

配置存在 MySQL `router_setting` 的 `checkinMakeup` 一行（整块 JSON），页面保存即生效。

## 配置

### 启动引导（`server/config.json`，gitignore）

- `listen`：监听地址与端口（默认 127.0.0.1:18796）
- `auth`：对外鉴权（默认关）。`enabled: true` 且 `token` 非空时，`/v1/*` 全部接口与
  `/api/router/*` 的写接口要求 `Authorization: Bearer <token>`；`/healthz`、静态页面与
  GET 读接口放行。token 留空视为未启用（配置笔误不锁死本机访问）。
  管理台在「设置 → 对外鉴权」页填同一个 token（存浏览器 localStorage），填过之后
  全部接口自动带头；客户端调 /v1/* 自己带 `Authorization` 头
- 本机 CSRF 防线（始终生效，与 `auth` 无关）：非 GET/HEAD/OPTIONS 的请求若带 `Origin` 头，
  其 host:port 必须与 `Host` 一致，且 `Host` 必须在白名单里（默认 127.0.0.1 / localhost /
  `[::1]` / 本服务监听地址），否则 403。浏览器跨站写请求必带 `Origin`（哪怕 text/plain
  不触发预检），拦的就是它；白名单另防 DNS rebinding（攻击域名解析到 127.0.0.1 时
  Origin 与 Host 会一致，光比两者相等拦不住）。curl / SDK / CLI 等不带 `Origin` 的客户端
  不受影响。把管理台挂到反向代理域名后面时，把该域名加进 `auth.hosts`（数组）
- `gateway.baseUrl`：Agent2API 网关地址（默认 http://127.0.0.1:18795）
- `gateway.apiKeyFile`：凭据文件（默认 `~/.dsh/.credentials.yaml`）
- `db`：MySQL 连接（host / port / user / password / database），默认与日报管家同库 `daily_panel`
- `sync`：同步频率与请求超时

### 路由配置（MySQL，唯一真源）

首次启动自动建表：`router_setting`（标量参数，能力分 / 归类映射也各占一行）/
`router_tier`（请求规格）/ `router_model_tier`（模型人工指定）/
`router_meta`（配置版本）/ `router_task_fail`（任务失败台账，按
`routing.taskFailKeepDays` 保留期自动清理，默认 30 天，0 = 不清）。
表为空时用 `config.json` 的 `routing` 段灌种子；之后管理台保存直接写库，重启从库读取。
保存是全量重写（先删后插），删除配置项 = 页面上删掉后保存。
数据库不可用时降级用本地文件配置：代理照跑，页面顶部提示，保存返回 503。
两个页面同时保存时用配置版本做乐观锁，版本对不上返回 409。

## 红线

- 不写 `agent2api.db`，不保存任何账号凭证
- 网关 Key 只从凭据文件/环境变量读取，不进日志
- 写网关只许：`a2a-acct-*` 单账号通道（建 / 改 / 清多余）、池组成员名单（加 / 移出，其他字段不动）、
  每日补签的单号签到（`POST /api/accounts/checkin`，一次一个号）

最后修改：2026-12-01
