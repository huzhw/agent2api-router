# Agent2API Router

独立的 Agent2API 路由服务（前后端分离，浏览器管理台）。

当前版本：**第一层 + 第二层骨架（只读对账）** —— 只读展示账号 / 渠道 / 模型目录，
并读网关路由组做单号组 dry-run 对账（当前目标 110 个，不写网关）。路由决策、请求透传、
请求流水等后续接入。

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

## 配置

可选 `server/config.json`（参考 `config.example.json`）：

- `listen`：监听地址与端口（默认 127.0.0.1:18796）
- `gateway.baseUrl`：Agent2API 网关地址（默认 http://127.0.0.1:18795）
- `gateway.apiKeyFile`：凭据文件（默认 `~/.dsh/.credentials.yaml`）
- `sync`：同步频率（账号 15s / 渠道目录 300s / 路由组 30s）与请求超时

## 红线

- 不写 `agent2api.db`，不改网关配置，不保存任何账号凭证
- 网关 Key 只从凭据文件/环境变量读取，不进日志