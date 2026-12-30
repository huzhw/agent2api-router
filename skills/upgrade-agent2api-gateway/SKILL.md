---
name: upgrade-agent2api-gateway
description: 升级笔记本（192.168.1.3）上的 Agent2API 网关（NSSM 服务 Agent2API-Gateway，18795）：查当前版本与最新正式版、下载校验官方服务端包、备份程序与数据库、停服替换、起服验收、失败自动还原、按备份回滚。凡是涉及「升级 / 更新 / 重装笔记本网关」「网关有新版本怎么上」「网关升级失败了怎么退回」时使用；不带参数一律只看不改，--apply 才动生产；改代码或配置仍按仓库规则先出方案等确认。
---

# 笔记本 Agent2API 网关升级

最后修改：2026-12-30

## 这个技能干什么

笔记本生产网关（`Agent2API-Gateway`）的面板一键更新不可用、官方安装脚本也不能跑，升级只能**手工换包**。本技能把整套动作收进一个脚本：查版本 → 下载校验 → 备份 → 停服替换 → 起服验收 → 失败自动还原 → 按备份回滚。

**它不判断「该不该升」**：新版本与现有数据、插件、Router 的兼容性要人先核对（第四节清单），核对无误才 `--apply`。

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

可选参数：`--backup=<目录名>` 指定备份（`gateway-*`）、`--cred=<路径>` 换 WinRM 凭据文件（默认 `C:\Users\Administrator\.laptop-ops-cred.xml`）。

**退出码**：`0` 成功；`1` 失败（未改动，或自动还原也失败需人工处理——脚本会打印手工恢复命令）；`2` 失败且已自动还原旧版本。任何失败先不带参数重跑一遍，看版本与 PID 确认现场。

**脚本的边界**：

- 升级只动程序目录（exe + ui）与备份目录，绝不碰数据目录里的账号 / 插件 / 配置，不碰 NSSM 服务定义与环境变量，不碰 Router；
- 只用官方包 `agent2api-server-windows-amd64.zip`，SHA-256 与官方发布值不一致在停服前就中止；已下载且校验通过的包会复用；
- **包从官方 CDN 取**（`cdn.agent2api.dev`），不走 GitHub Release 直链——后者在笔记本上只有约 10 KB/s，30MB 要跑近一小时；CDN 实测笔记本约 124 KB/s、主力机约 694 KB/s；CDN 取不到时自动回落 GitHub API，两条路都以实际下载到的文件重算 SHA-256 为准；
- 停服 → 备份数据库 → 替换 → 起服 → 验收在同一次远程调用里完成（WinRM 断线不会留下半升级状态），验收项见第三节；
- 升级停服窗口约 1～2 分钟，期间经 Router 的请求会失败重试（Router 有 10s→20s→40s→60s 退避，不用管）。

## 三、脚本流程（四个阶段）

| 阶段 | 做什么 | 失败时 |
|---|---|---|
| status（只读） | 服务状态、PID、当前版本、账号数、插件就绪数、最新正式版与官方校验值、备份清单 | 只报错，不动任何东西 |
| prepare | 下载官方包并校验 SHA-256 → 解压到 `_pkgs\a2a-extract-<版本>` → 备份 exe + ui 到 `_deploy-backups\gateway-<旧版本>-<时间戳>\`（含 `manifest.json`） | 网关全程不受影响（未停服） |
| switch | 停服（等进程退出，不硬杀）→ 备份数据库三件（db / wal / shm）→ 替换 exe 与 ui → 起服 → 逐项验收 | **验收不过就地还原 exe + ui + 数据库并起回旧版** |
| rollback（`--rollback`） | 从 `gateway-*` 备份还原程序（`--with-db` 才连库） | 还原前自动停服；带 `--with-db` 而备份里没有库时拒绝执行 |

升级 / 回滚验收硬标准（switch 内部逐项检查，全过才算成功）：

**官方包从哪来**：发布元数据与安装包优先取官方 CDN `cdn.agent2api.dev`。清单接口 `https://cdn.agent2api.dev/agent2api/feeds/updates/releases.json` 列出全部正式版，字段与 GitHub Release API 同构（`tag_name` / `prerelease` / `published_at` / `assets[].browser_download_url` / `assets[].digest`）；资产直链形如 `cdn.agent2api.dev/agent2api/installers/<仓库>/<tag>/<该资产 sha256>/<资产名>`，URL 里自带该资产的 sha256。CDN 取不到（feed 不可达、没有该版本、资产缺 `digest`）时自动回落 GitHub API 并下载 `.sha256` 边车文件核对。两条路径都以**实际下载到的文件重算 SHA-256** 为准，哈希不符在停服前中止。已下载且校验通过的包按 `<资产名>-<版本>.zip` 存在 `_pkgs\` 时直接复用。


1. 18795 监听 PID 变了（`/health` 返回 ok 单独不算数，旧进程也返回 ok）；
2. `/health` 返回 `status=ok`；
3. `/api/plugins` 的 `host.ready=true` 且全部插件包 `phase=ready`；
4. `/api/panel/status` 的版本 = 目标版本；
5. 账号数不比升级前少。

网关升级备份目录布局：`agent2api-server.exe` + `ui\`（`prepare` 备份的升级前原 ui）+ `ui-old\`（switch 时被替换下来的线上 ui）+ `install-service.ps1` + `db\agent2api.db*` + `manifest.json`（记录 fromVersion / toVersion / 各文件哈希；旧备份没有 manifest 时按目录名解析版本、ui 取 `ui\`）。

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

- **ps/ 下的脚本必须纯 ASCII**：Windows PowerShell 5.1 对无 BOM 文件按系统 ANSI 代码页解析，一个中文字符就能把引号配错、报「缺少右}」。`upgrade-gateway.mjs` 每次运行都会检查这一点，新增/修改阶段脚本后同时检查 `selftest.ps1` 纯 ASCII。
- **PowerShell 变量名不区分大小写**：循环里写 `$assetName` 会直接覆盖参数 `$AssetName`，同名匹配永远失败；局部变量避开参数名的其他大小写变体。
- **`nssm get` 输出是 UTF-16**：读出来要 `-replace "`0", ''` 清洗，否则字符串比较、`Test-Path` 全部落空。
- **`nssm get` 在重定向管道里会挂死**：`& $nssm get ... 2>&1 | ForEach-Object` 这种写法会把整个远程会话卡住（进程只能强杀）。要读网关服务的环境变量，直接读注册表更快更稳：`(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\Agent2API-Gateway\Parameters').AppEnvironmentExtra`（REG_MULTI_SZ，末位是空串终止符）。
- **GitHub Release 下载慢到等不起**：笔记本直连 GitHub 约 10 KB/s、主力机约 32 KB/s，30MB 的包要 16～50 分钟，`prepare` 阶段会一直卡在那儿（表现为 node 进程 CPU 不动、笔记本 `_pkgs` 里既无 `.part` 也无成品）。走官方 CDN 直链（见第三节）就快得多；实在要人工下包，按 `<资产名>-<版本>.zip` 放进笔记本 `_pkgs\` 再重跑 `--apply`，脚本命中哈希会直接复用。
- **下载中断留下的 `.part` 可能长期被锁**：写它的进程被强杀后，文件句柄仍留在 WinRM 会话里，`Remove-Item` 报「正由另一进程使用」且不会自行释放。所以下载用的临时文件名带唯一后缀（`.part-<8位随机>`），旧文件锁着也绕得开；清理临时文件是尽力而为，删不掉不算失败。
- **网关环境变量在 NSSM 的 `Parameters\AppEnvironmentExtra`**，不在服务注册表的 `Environment` 多字符串里；升级只换文件，这两处都不碰。
- **数据迁移不自动回退**：新版本首次启动可能迁移 SQLite 且不会迁回来。所以切换失败时脚本把数据库连同程序一起还原；手工 `--rollback` 不带 `--with-db` 只还原程序时，要清楚库还停在新版结构上。
- **`--with-db` 会丢数据**：还原到备份时刻，升级之后产生的请求流水一并回退。默认不还原库正是为此。
- **离线自测只保证阶段逻辑**：`scripts/selftest.ps1` 在主力机沙箱里跑全部场景（只 mock 服务控制、端口、网关接口、发布元数据网络层，覆盖升级、回滚、CDN 优先取元数据与回落 GitHub、下载绕开被锁的旧临时文件等 17 个场景），改 ps/ 脚本后必须跑它；但它不能发现「真实网关 / 真实 GitHub」上的差异，首次对真实环境跑新阶段时，先用只看模式与 `--rollback` 预演。

## 六、维护提示

- 换服务名 / 端口 / 目录 / 凭据路径 → 同步改 `scripts/upgrade-gateway.mjs` 顶部常量、`SKILL.md` 第一节表格与 `docs/dev-spec` `08-15`。
- 上游改了发布资产名（不再是 `agent2api-server-windows-amd64.zip`）→ 改 `ASSET_NAME` 常量与本文第二节。
- 上游改了 CDN 发布源（feed 地址、清单字段名、资产直链形态）→ 只改 `remote-common.ps1` 里 `Get-CdnReleaseInfo`；取不到时它会自动回落 GitHub，所以改坏了不会让升级彻底不可用，但会让下载退回慢速路径 —— 改完必须跑 `selftest.ps1` 的 CDN 场景并用只看模式确认元数据仍取得到。
- 网关将来支持了一键更新（服务改回官方 `install-service.ps1` 形态）→ 本技能整体重写，`08-15` 同步。
