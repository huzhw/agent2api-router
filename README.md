# Agent2API Router

独立的 Agent2API 路由服务（前后端分离，浏览器管理台）。

当前版本：**第二层：单账号路由 + 请求透传 + 配置入库** —— 从模型池里按「渠道 → 账号 → 规格 → 模型」
挑一个单账号通道转发请求；管理台可看状态、改参数、改规格、核对通道。
路由策略配置存 MySQL；网关只读（账号 / 模型目录 / 模型池），只写 `a2a-acct-*` 单账号通道。

## 目录

- `server/`：Node 22 + Fastify 后端（端口 18796），只读网关 `127.0.0.1:18795`
- `web/`：Vue 3 + Naive UI + Vite 前端，构建产物由后端静态托管
- `docs/`：设计方案文档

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

- 日常：总览 / 现在状态 / 请求流水 / 账号 / 模型目录
- 配置：调度参数 / 请求规格 / 模型规格 / 调度规则
- 维护：账号通道核对 / 模型池名单 / 服务设置

## 配置

### 启动引导（`server/config.json`，gitignore）

- `listen`：监听地址与端口（默认 127.0.0.1:18796）
- `gateway.baseUrl`：Agent2API 网关地址（默认 http://127.0.0.1:18795）
- `gateway.apiKeyFile`：凭据文件（默认 `~/.dsh/.credentials.yaml`）
- `db`：MySQL 连接（host / port / user / password / database），默认与日报管家同库 `daily_panel`
- `sync`：同步频率与请求超时

### 路由配置（MySQL，唯一真源）

首次启动自动建表：`router_setting`（标量参数）/ `router_tier`（请求规格）/
`router_model_tier`（模型人工指定）/ `router_meta`（配置版本）。
表为空时用 `config.json` 的 `routing` 段灌种子；之后管理台保存直接写库，重启从库读取。
数据库不可用时降级用本地文件配置：代理照跑，页面顶部提示，保存返回 503。
两个页面同时保存时用配置版本做乐观锁，版本对不上返回 409。

## 红线

- 不写 `agent2api.db`，不改网关配置，不保存任何账号凭证
- 网关 Key 只从凭据文件/环境变量读取，不进日志
- 只写 `a2a-acct-*` 单账号通道，池组和其他组一律不碰
