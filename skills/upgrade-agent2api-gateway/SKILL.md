---
name: upgrade-agent2api-gateway
description: 升级笔记本（192.168.1.3）上的 Agent2API 网关（NSSM 服务 Agent2API-Gateway，18795）：查当前版本与最新正式版、下载校验官方服务端包、备份程序与数据库、停服替换、起服验收、失败自动还原、按备份回滚。凡是涉及「升级 / 更新 / 重装笔记本网关」「网关有新版本怎么上」「网关升级失败了怎么退回」时使用；不带参数一律只看不改，--apply 才动生产；改代码或配置仍按仓库规则先出方案等确认。
---

# 笔记本 Agent2API 网关升级

最后修改：2026-12-26

## 这个技能干什么

笔记本生产网关（`Agent2API-Gateway`）的面板一键更新不可用、官方安装脚本也不能跑，升级只能**手工换包**。本技能把整套动作收进一个脚本：查版本 → 下载校验 → 备份 → 停服替换 → 起服验收 → 失败自动还原 → 按备份回滚。

**它不判断「该不该升」**：新版本与现有数据、插件、Router 的兼容性要人先核对（第五节清单），核对无误才 `--apply`。

## 一、部署形态（为什么只能手工换包）

| 项 | 值 |
|---|---|
| 服务名 | `Agent2API-Gateway`（NSSM 托管，`D:\ServerStack\nssm\nssm.exe`） |
| 程序目录 | `D:\ServerStack\agent2api`（`agent2api-server.exe` + `ui\` + `install-service.ps1`） |
| 数据目录 | `D:\ServerStack\agent2api-data`（环境变量 `AGENT2API_PROXY_HOME`） |
| 端口 | 18795（`AGENT2API_PROXY_PORT`）；Router 同机 18796 |
| UI 目录 | `D:\ServerStack\agent2api\ui`（未设 `AGENT2API_UI_DIR`，默认取 exe 同级 `ui/`） |
| 启动参数 | 空（不带 `--service`，网关自认 foreground 形态） |
| 凭据 | Router 的 `D:\ServerStack\router-app\server\gateway-api.key` 里 `AGENT2API_API_KEY:` 那一行 |

一键更新不可用的两条原因（网关 `/api/update/status` 自报 `updateCapability = manual / unmanaged`）：

1. 内置更新器把服务名**硬编码**为 `Agent2API`，笔记本服务叫 `Agent2API-Gateway`，更新器读不到 `HKLM\SYSTEM\CurrentControlSet\Services\Agent2API\Parameters\UpdateInstallDir`；
2. 启动参数没有 `--service`，网关按 foreground 形态上报，Windows 服务更新链路整个不可用。

**禁止跑包里的 `install-service.ps1`**：它只认服务名 `Agent2API`，在这台机器上会当成全新安装——新建一个 `C:\Agent2API` + `C:\ProgramData\Agent2API` + 端口 3065 的第二个服务，与现有 18795 抢端口，数据目录还是空的。

## 二、怎么跑（在仓库根目录）

```bash
# 只看：当前版本 / 目标版本 / PID / 服务状态 / 备份清单，不改任何东西
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs

# 升到最新正式版（先只看 + 核对清单，再执行）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --apply

# 升（或退）到指定版本；--rollback 同理可加 --backup=<目录名> 指定备份
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --apply --version=3.7.6

# 回滚：不带 --apply 只预演（会还原哪份备份、动不动数据库）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply            # 只还原 exe + ui，数据库不动
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply --with-db  # 连数据库还原到备份时刻
```

可选参数：`--backup=<目录名>` 指定备份、`--cred=<路径>` 换 WinRM 凭据文件（默认 `C:\Users\Administrator\.laptop-ops-cred.xml`）。

**退出码**：`0` 成功；`1` 失败（未改动，或自动还原也失败需人工处理——脚本会打印手工恢复命令）；`2` 失败且已自动还原旧版本。任何失败先不带参数重跑一遍，看版本与 PID 确认现场。

**脚本的边界**：

- 只动程序目录（exe + ui）与备份目录，绝不碰数据目录里的账号 / 插件 / 配置，不碰 NSSM 服务定义与环境变量，不碰 Router；
- 只用官方包 `agent2api-server-windows-amd64.zip`，SHA-256 与 GitHub Release 的 `.sha256` 不一致在停服前就中止；已下载且校验通过的包会复用；
- 停服 → 备份数据库 → 替换 → 起服 → 验收在同一次远程调用里完成（WinRM 断线不会留下半升级状态），验收项见第四节；
- 停服窗口约 1～2 分钟，期间经 Router 的请求会失败重试（Router 有 10s→20s→40s→60s 退避，不用管）。

## 三、脚本流程（四个阶段）

| 阶段 | 做什么 | 失败时 |
|---|---|---|
| status（只读） | 服务状态、PID、当前版本、账号数、插件就绪数、最新正式版与官方校验值、备份清单 | 只报错，不动任何东西 |
| prepare | 下载官方包并校验 SHA-256 → 解压到 `_pkgs\a2a-extract-<版本>` → 备份 exe + ui 到 `_deploy-backups\gateway-<旧版本>-<时间戳>\`（含 `manifest.json`） | 网关全程不受影响 |
| switch | 停服（等进程退出，不硬杀）→ 备份数据库三件（db / wal / shm）→ 替换 exe 与 ui → 起服 → 逐项验收 | **验收不过就地还原 exe + ui + 数据库并起回旧版** |
| rollback | 从备份还原（默认只还原程序；`--with-db` 才连库） | 还原前自动停服；带 `--with-db` 而备份里没有库时拒绝执行 |

验收硬标准（switch 内部逐项检查，全过才算成功）：

1. 18795 监听 PID 变了（`/health` 返回 ok 单独不算数，旧进程也返回 ok）；
2. `/health` 返回 `status=ok`；
3. `/api/plugins` 的 `host.ready=true` 且全部插件包 `phase=ready`；
4. `/api/panel/status` 的版本 = 目标版本；
5. 账号数不比升级前少。

备份目录布局：`agent2api-server.exe` + `ui\`（被替换下来的旧 ui 放在 `ui-old\`）+ `install-service.ps1` + `db\agent2api.db*` + `manifest.json`（记录 fromVersion / toVersion / 各文件哈希；旧备份没有 manifest 时按目录名解析版本、ui 取 `ui\`）。

## 四、升级前核对清单（`--apply` 之前必须过一遍）

脚本不判断兼容性，这三件事人工核对，任何一项不确定就先不动生产：

1. **库表结构**：Router 直读网关 SQLite（`requests`、`request_daily`、`checkin_records`、`account_usage_records`、`kv`、`accounts`、`agent2api_usage_daily`）。比对两个 tag 的建表文件：
   ```bash
   git -C "D:/tools/Agent2API" diff --name-only v<旧> v<新> -- "desktop-tauri/src-tauri/server/src/**/sql.rs"
   ```
   有输出就要逐个看改动，确认 Router 读的列没被改。
2. **插件协议**：比对 `desktop-tauri/src-tauri/protocol/src/limits.rs` 的 `PROTOCOL_VERSION`；不一致时已装插件包全部要等官方出新包才能升。
3. **Router 依赖的网关接口**：`/api/accounts/{*rest}`（batch、usage/snapshot、checkin、connections）、`/api/checkin-center`、`/api/checkin-schedules`、`/api/models/manage|mappings|state`、`/api/custom-providers`、`/api/plugins`、`/api/routing/groups`、`/api/update/status`。核对两版间这些 handler 文件有没有动。

**核对方法的坑**：GitHub compare 接口（`/compare/A...B`）**最多返回 300 个文件**，大版本 diff 会静默截断，漏掉的恰好可能是关键文件。核对一律用本地仓库 `git -C "D:/tools/Agent2API" diff v<旧> v<新>`（先 `git fetch origin --tags`）。

## 五、坑

- **ps/ 下的脚本必须纯 ASCII**：Windows PowerShell 5.1 对无 BOM 文件按系统 ANSI 代码页解析，一个中文字符就能把引号配错、报「缺少右}」。`upgrade-gateway.mjs` 每次运行都会检查这一点。
- **PowerShell 变量名不区分大小写**：循环里写 `$assetName` 会直接覆盖参数 `$AssetName`，同名匹配永远失败；局部变量避开参数名的其他大小写变体。
- **`nssm get` 输出是 UTF-16**：读出来要 `-replace "`0", ''` 清洗，否则字符串比较、`Test-Path` 全部落空。
- **网关环境变量在 NSSM 的 `Parameters\AppEnvironmentExtra`**，不在服务注册表的 `Environment` 多字符串里；升级只换文件，这两处都不碰。
- **数据迁移不自动回退**：新版本首次启动可能迁移 SQLite 且不会迁回来。所以切换失败时脚本把数据库连同程序一起还原；手工 `--rollback` 不带 `--with-db` 只还原程序时，要清楚库还停在新版结构上。
- **`--with-db` 会丢数据**：还原到备份时刻，升级之后产生的请求流水一并回退。默认不还原库正是为此。
- **离线自测只保证阶段逻辑**：`scripts/selftest.ps1` 在主力机沙箱里跑全部场景（只 mock 服务控制、端口、网关接口、GitHub 网络层），改 ps/ 脚本后必须跑它；但它不能发现「真实网关 / 真实 GitHub」上的差异，首次对真实环境跑新阶段时，先用只看模式与 `--rollback` 预演。

## 六、维护提示

- 换服务名 / 端口 / 目录 / 凭据路径 → 同步改 `scripts/upgrade-gateway.mjs` 顶部常量、`SKILL.md` 第一节表格与 `docs/dev-spec` `08-15`。
- 上游改了发布资产名（不再是 `agent2api-server-windows-amd64.zip`）→ 改 `ASSET_NAME` 常量与本文第二节。
- 网关将来支持了一键更新（服务改回官方 `install-service.ps1` 形态）→ 本技能整体重写，`08-15` 同步。
