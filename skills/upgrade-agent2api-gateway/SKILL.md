---
name: upgrade-agent2api-gateway
description: 升级笔记本（192.168.1.3）上的 Agent2API 网关（NSSM 服务 Agent2API-Gateway，18795）：查当前版本与最新正式版、下载校验官方服务端包、自动打渠道与插件卡片图标兜底补丁、备份程序与数据库、停服替换、起服验收、失败自动还原、按备份回滚；支持单独给当前线上 ui 打图标补丁 / 回滚补丁（不换 exe、不动数据库）。凡是涉及「升级 / 更新 / 重装笔记本网关」「网关有新版本怎么上」「网关升级失败了怎么退回」「渠道或插件卡片图标缺失补丁」时使用；不带参数一律只看不改，--apply 才动生产；改代码或配置仍按仓库规则先出方案等确认。
---

# 笔记本 Agent2API 网关升级

最后修改：2026-12-29

## 这个技能干什么

笔记本生产网关（`Agent2API-Gateway`）的面板一键更新不可用、官方安装脚本也不能跑，升级只能**手工换包**。本技能把整套动作收进一个脚本：查版本 → 下载校验 → 打图标补丁（可关） → 备份 → 停服替换 → 起服验收 → 失败自动还原 → 按备份回滚；也能在不升级版本的前提下给当前线上的 `ui` 单独打 / 回滚图标兜底补丁。补丁有**两个目标**：渠道 / 账号图标（`provider-icon` chunk）与插件卡片图标（`plugins-page` chunk，Magpie 脚本插件）。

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

# 升级但不打渠道图标补丁（显式跳过，仅在确认上游写法变化或不需要补丁时用）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --apply --no-icon-patch

# 单独给当前线上 ui 打图标补丁（不换 exe、不动数据库；当前已是目标版本时用这个）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons                     # 只读预演检查报告
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --apply             # 执行（失败自动还原 ui）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --rollback          # 预演回滚单独补丁的 ui
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --rollback --apply  # 还原最近一份 ui-icon-patch-* 备份的 ui
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --rollback --apply --backup=ui-icon-patch-<时间戳>

# 回滚：不带 --apply 只预演（会还原哪份备份、动不动数据库）
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply            # 只还原 exe + ui，数据库不动
node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply --with-db  # 连数据库还原到备份时刻
```

可选参数：`--backup=<目录名>` 指定备份（普通回滚用 `gateway-*`，单独补丁回滚用 `ui-icon-patch-*`）、`--cred=<路径>` 换 WinRM 凭据文件（默认 `C:\Users\Administrator\.laptop-ops-cred.xml`）。`--no-icon-patch` 只用于升级；`--patch-icons` 不能与 `--version` / `--with-db` / `--no-icon-patch` 同用。

**退出码**：`0` 成功；`1` 失败（未改动，或自动还原也失败需人工处理——脚本会打印手工恢复命令）；`2` 失败且已自动还原旧版本（或自动还原原 `ui`）。任何失败先不带参数重跑一遍，看版本与 PID 确认现场。

**脚本的边界**：

- 升级只动程序目录（exe + ui）与备份目录，绝不碰数据目录里的账号 / 插件 / 配置，不碰 NSSM 服务定义与环境变量，不碰 Router；
- 单独 `--patch-icons` 只替换 `ui` 目录：不换 `agent2api-server.exe`、不备份也不还原数据库，版本号保持不变；备份存为 `_deploy-backups\ui-icon-patch-<时间戳>\`（不以 `gateway-` 开头，普通 `--rollback` 不会选中它）；
- 只用官方包 `agent2api-server-windows-amd64.zip`，SHA-256 与官方发布值不一致在停服前就中止；已下载且校验通过的包会复用；
- **包从官方 CDN 取**（`cdn.agent2api.dev`），不走 GitHub Release 直链——后者在笔记本上只有约 10 KB/s，30MB 要跑近一小时；CDN 实测笔记本约 124 KB/s、主力机约 694 KB/s；CDN 取不到时自动回落 GitHub API，两条路都以实际下载到的文件重算 SHA-256 为准；
- 停服 → 备份数据库 → 替换 → 起服 → 验收在同一次远程调用里完成（WinRM 断线不会留下半升级状态），验收项见第三节；单独补丁的 `ui` 切换与失败还原也在同一次远程调用里完成；
- 升级停服窗口约 1～2 分钟；单独补丁只换 `ui`，停服窗口约十几秒，期间经 Router 的请求会失败重试（Router 有 10s→20s→40s→60s 退避，不用管）。

## 三、脚本流程（五个阶段）

| 阶段 | 做什么 | 失败时 |
|---|---|---|
| status（只读） | 服务状态、PID、当前版本、账号数、插件就绪数、最新正式版与官方校验值、备份清单 | 只报错，不动任何东西 |
| prepare | 下载官方包并校验 SHA-256 → 解压到 `_pkgs\a2a-extract-<版本>` → **打图标补丁（停服前，可关）** → 备份 exe + ui 到 `_deploy-backups\gateway-<旧版本>-<时间戳>\`（含 `manifest.json`，记录补丁结果） | 网关全程不受影响（补丁锚点检查失败也在此阶段中止，未停服） |
| switch | 停服（等进程退出，不硬杀）→ 备份数据库三件（db / wal / shm）→ 替换 exe 与 ui → 起服 → 逐项验收 | **验收不过就地还原 exe + ui + 数据库并起回旧版** |
| patch（`--patch-icons`） | 预演直接只读检查线上 `ui`；执行时先从当前版本官方 zip（校验 SHA-256）提取**干净原版 `ui`** 打补丁（不拿线上 `ui` 当底子） → 短暂停服 → 只替换 `ui` → 起服验收 | 检查失败在停服前中止、线上不动；验收不过**自动把原 `ui` 移回并起回服务**（`rolledBack=true`，退出码 2） |
| rollback（`--rollback`） | 从 `gateway-*` 备份还原程序（`--with-db` 才连库）；`--patch-icons --rollback` 则从 `ui-icon-patch-*` 备份只还原 `ui` | 还原前自动停服；带 `--with-db` 而备份里没有库时拒绝执行 |

升级 / 回滚验收硬标准（switch 内部逐项检查，全过才算成功）：

**官方包从哪来**：发布元数据与安装包优先取官方 CDN `cdn.agent2api.dev`。清单接口 `https://cdn.agent2api.dev/agent2api/feeds/updates/releases.json` 列出全部正式版，字段与 GitHub Release API 同构（`tag_name` / `prerelease` / `published_at` / `assets[].browser_download_url` / `assets[].digest`）；资产直链形如 `cdn.agent2api.dev/agent2api/installers/<仓库>/<tag>/<该资产 sha256>/<资产名>`，URL 里自带该资产的 sha256。CDN 取不到（feed 不可达、没有该版本、资产缺 `digest`）时自动回落 GitHub API 并下载 `.sha256` 边车文件核对。两条路径都以**实际下载到的文件重算 SHA-256** 为准，哈希不符在停服前中止。已下载且校验通过的包按 `<资产名>-<版本>.zip` 存在 `_pkgs\` 时直接复用。


1. 18795 监听 PID 变了（`/health` 返回 ok 单独不算数，旧进程也返回 ok）；
2. `/health` 返回 `status=ok`；
3. `/api/plugins` 的 `host.ready=true` 且全部插件包 `phase=ready`；
4. `/api/panel/status` 的版本 = 目标版本；
5. 账号数不比升级前少。

单独 `patch` 阶段的验收硬标准：PID 变了 + `/health` ok + 插件全部 `ready` + 面板版本**保持为当前版本不变**（非空且可读）+ 线上文件数与打好补丁的副本一致且补丁 chunk 文件存在（含渠道图标 chunk 与插件卡片 chunk 两个目标）；**不检查账号数变化也不还原数据库**。

### 渠道图标兜底补丁规则（`remote-common.ps1` 的 `Invoke-UiIconPatch`）

补丁有**两个独立目标**，各自成对出现（渠道图标 → `provider-icon-*.js` chunk；插件卡片图标 → `plugins-page-*.js` chunk）：

**目标一：渠道 / 账号图标**（只修改 `provider-icon`（`useProviderIcon` 所在 chunk）的代码内容，其余改动仅改引用文件名（`provider-icons-*.js` 映射表只读不改）：

1. **先检查官方修没修（6 个独立子项）**：内置表 `provider-icons-*.js` 是否已收 `trae-cn` / `trae-global` / `opencode-go`；`useProviderIcon` chunk 是否已含 `-plugin` 处理、`wbPresetProviders`/`presetKey`/`customList` 自定义预设兜底、`kimi-code`/`api.kimi.com` 兜底。**官方已具备的子项跳过不注入**（报告中列在 `skippedOfficialItems`）；**6 项官方全具备时整体跳过（`official-already-complete`），零文件改动**；已含 v2 补丁标记 `a2a-icon-patch-v2` 时幂等跳过（`already-patched`）；单独补丁检测到旧 v1 原地引用补丁（`a2a-icon-patch-v1`）或混合状态时，预演报 `legacyRebuild = true`，执行时从官方原版 `ui` 重打自愈。
2. **官方结果优先**：包裹 `return useImageFallback(icon, fallback)` 的最终 fallback 值（注入 `__a2aIconPick`）——只要官方算出的 fallback 非空就原样返回官方结果；**只有官方算出空串**时才按本次未跳过子项的顺序补：内置别名映射（`trae-cn` / `trae-global` → `assets/providers/trae.png`，`opencode-go` → `assets/providers/opencode-go.png`）→ 剥 `-plugin` 后缀查内置表（`zcode-plugin` → `zcode.png`）→ 自定义渠道按 `presetKey`（或规范化 `baseUrl` 同项）取 `wbPresetProviders.iconOf` → `api.kimi.com` 域名返回 `assets/agents/kimi-code.png` → 仍空则返回空串（保持原首字母占位）。全部 `if/else` 写法，不 import 任何新模块。
3. **唯一锚点校验，不过绝不硬打**：在干净基准上要求未含补丁标记、恰好 1 个原版 `provider-icon-*.js`（排除 `provider-icons-*`）、1 处 `function fn(p, fb = table[p] || "")` 函数签名（且 `table` 的下标变量名必须等于 `p`）和 1 处 `return hook(icon, fb)` 调用，同时不能与已有标识符重名；任一不满足**在写文件前直接抛错中止**。
4. **级联换新文件名，旧 chunk 全部原样保留（v2 核心规则）**：`islands/chunks/` 下**所有** `.js` 在服务端都走 `Cache-Control: immutable`（与文件名是否含 hash 无关），因此**任何位于 `islands/chunks/` 的既有文件都不允许原地改内容、也不允许删除**（否则浏览器旧缓存会拿旧内容或去请求已删文件导致 404）。实现：先沿反向引用把传递引用了补丁 chunk 的所有 `chunks` 下 `.js` **一次性收进闭包**（循环引用也一次收全、不死循环），给它们各自分配**与磁盘现存文件名零冲突的新唯一文件名**，再用**单次正则回调替换**改写引用（一遍完成，不递归替换结果）；新文件以新路径落盘，**原有旧 chunk 原封不动保留在目录里**；非 chunks 固定入口（`islands/ui.js`、`.html` 等走 `no-cache`）保留原文件名、仅在内容含引用变更时原地更新。落盘后做闭包校验，保证新链路每个引用目标在磁盘上存在。效果：普通 F5 从新 `ui.js`（`no-cache`）加载全新引用链，旧缓存/旧标签页照旧加载旧文件链全部 200。图标图片用网关自带的 `ui/assets/providers/` 与 `ui/assets/agents/` 资源，不往包里加图片。

**目标二：插件卡片图标**（Magpie 脚本插件在「插件」页的卡片图标）：

1. **背景**：插件图标由网关从 Magpie 社区注册表下载后缓存在 `script-plugins/icons/`，下载地址固定指向 `raw.githubusercontent.com`；**笔记本连不上 GitHub**（实测 4 个 IP 全部不通），下载失败后进入 1 小时退避，`/api/plugins` 里该插件的 `icon` 就是空 → 卡片显示占位图（官方自带的 `<svg>` 占位，不是裂图）。
2. **定位靠语义不靠变量名**（上游压缩后标识符会变）：`provider-icons-*.js` 里含 `script-icons` 的导出函数 = 脚本图标解析器 → 插件页 chunk 里的 import 别名 → 包住它的 `useCallback` → 4 处 `icon:<包装>(x.icon)` 调用点。任何一环对不上就在**写文件前抛错中止**，绝不半途硬打。
3. **官方图标优先**：注入 `__a2aPluginIcon(current, item)`，官方算出的图标非空就原样返回；**只有官方算出空串**才按插件的 `providers[].id` 回退内置图标。
4. **回退表不硬编码**：helper 直接读**上游自己的 provider → 资源映射表**（`provider-icons-*.js` 导出的 `B`），上游以后加渠道自动跟上；同时剥 `-plugin` / `-ai` 后缀再查一次，`trae-cn` / `trae-global` 回退到 `trae`。页面没导入该表时，补丁自动在原 `provider-icons` import 语句里补一条别名。
5. **兜底路径用根相对**（`/assets/providers/x.png`）：官方解析器返回的是绝对 URL，混用两种形态会让 `<img>` 裂开；根相对路径按网关源解析，不需要拿到页面基址。
6. **与目标一叠加**：两个目标各自算新 chunk 名、一起进同一条级联闭包改名流程，互不影响；官方已修好某一侧时该侧整体跳过（`official-already-complete` / `skipped-no-chunk` / `already-patched`）。

单独补丁的干净基准（`Resolve-CleanBaseUiDir`）：取当前运行面板版本对应的官方包 `agent2api-server-windows-amd64-<版本>.zip`——本地 `_pkgs` 已有该 zip 且 SHA-256 与升级备份 `manifest.json` 记录的 `zipSha` 一致时直接复用，否则调 `Get-ReleaseInfo` 按 `releases/tags/v<版本>` 拉官方 `.sha256` 校验后下载；解压到临时目录取原版 `ui`，绝不用线上可能已被改动的 `ui` 当打补丁底子。

网关升级备份目录布局：`agent2api-server.exe` + `ui\`（`prepare` 备份的升级前原 ui）+ `ui-old\`（switch 时被替换下来的线上 ui，升级前若线上已打过补丁它也在里面）+ `install-service.ps1` + `db\agent2api.db*` + `manifest.json`（记录 fromVersion / toVersion / 各文件哈希与 `iconPatch` 摘要；旧备份没有 manifest 时按目录名解析版本、ui 取 `ui\`）。

单独图标补丁备份目录布局（`_deploy-backups\ui-icon-patch-<时间戳>\`）：`ui-old\`（打补丁前的线上原 `ui` 完整目录）+ `manifest.json`（`kind = ui-icon-patch`、版本与补丁摘要）。回滚它只用 `--patch-icons --rollback [--apply]`，不要用普通 `--rollback`。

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

- **ps/ 下的脚本必须纯 ASCII**：Windows PowerShell 5.1 对无 BOM 文件按系统 ANSI 代码页解析，一个中文字符就能把引号配错、报「缺少右}」。`upgrade-gateway.mjs` 每次运行都会检查这一点（含 `patch.ps1`），新增/修改阶段脚本后同时检查 `selftest.ps1` 纯 ASCII。
- **`islands/chunks/` 下所有 `.js` 的响应头都是 `max-age=31536000, immutable`**（服务端 `is_hashed_chunk_path` 只按目录与扩展名判定，**不看文件名里有没有 hash**）：禁止原地改其中任何既有文件的内容（哪怕它只改了 import 文件名也不行），也禁止删旧文件让旧缓存 404；被引用链改动到的 chunk 必须**全部换新文件名落盘并保留旧文件**，只让 `ui.js` / `.html` 这类 `no-cache` 固定入口改指新文件名。
- **PowerShell 变量名不区分大小写**：循环里写 `$assetName` 会直接覆盖参数 `$AssetName`，同名匹配永远失败；局部变量避开参数名的其他大小写变体。
- **`nssm get` 输出是 UTF-16**：读出来要 `-replace "`0", ''` 清洗，否则字符串比较、`Test-Path` 全部落空。
- **`nssm get` 在重定向管道里会挂死**：`& $nssm get ... 2>&1 | ForEach-Object` 这种写法会把整个远程会话卡住（进程只能强杀）。要读网关服务的环境变量，直接读注册表更快更稳：`(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\Agent2API-Gateway\Parameters').AppEnvironmentExtra`（REG_MULTI_SZ，末位是空串终止符）。
- **GitHub Release 下载慢到等不起**：笔记本直连 GitHub 约 10 KB/s、主力机约 32 KB/s，30MB 的包要 16～50 分钟，`prepare` 阶段会一直卡在那儿（表现为 node 进程 CPU 不动、笔记本 `_pkgs` 里既无 `.part` 也无成品）。走官方 CDN 直链（见第三节）就快得多；实在要人工下包，按 `<资产名>-<版本>.zip` 放进笔记本 `_pkgs\` 再重跑 `--apply`，脚本命中哈希会直接复用。
- **下载中断留下的 `.part` 可能长期被锁**：写它的进程被强杀后，文件句柄仍留在 WinRM 会话里，`Remove-Item` 报「正由另一进程使用」且不会自行释放。所以下载用的临时文件名带唯一后缀（`.part-<8位随机>`），旧文件锁着也绕得开；清理临时文件是尽力而为，删不掉不算失败。
- **网关环境变量在 NSSM 的 `Parameters\AppEnvironmentExtra`**，不在服务注册表的 `Environment` 多字符串里；升级只换文件，这两处都不碰。
- **数据迁移不自动回退**：新版本首次启动可能迁移 SQLite 且不会迁回来。所以切换失败时脚本把数据库连同程序一起还原；手工 `--rollback` 不带 `--with-db` 只还原程序时，要清楚库还停在新版结构上。
- **`--with-db` 会丢数据**：还原到备份时刻，升级之后产生的请求流水一并回退。默认不还原库正是为此；单独 `--patch-icons` 不碰数据库也不提供连库回滚。
- **单独补丁备份目录绝不叫 `gateway-*`**：`Get-GatewayBackupDirs` 按 `gateway-*` 挑最新备份做普通回滚，若把只含 `ui` 的备份起成 `gateway-` 前缀，会让 `--rollback` 误选它并因缺 `exe` 失败。
- **离线自测只保证阶段逻辑**：`scripts/selftest.ps1` 在主力机沙箱里跑全部场景（只 mock 服务控制、端口、网关接口、发布元数据网络层，覆盖升级、回滚、补丁检查、官方部分/全部修好让位、循环引用闭包改名与旧文件保留、v1 原地污染重打自愈、插件卡片图标兜底注入 / 幂等 / 页面 chunk 缺失跳过 / 锚点变形中止、单独补丁失败自动还原、CDN 优先取元数据与回落 GitHub、下载绕开被锁的旧临时文件等 28 个场景），改 ps/ 脚本后必须跑它；但它不能发现「真实网关 / 真实 GitHub」上的差异，首次对真实环境跑新阶段时，先用只看模式与 `--rollback` 预演。
- **插件卡片图标补丁的锚点会随上游改版失效**：定位靠语义（`script-icons` 导出函数 → import 别名 → `useCallback` 包装 → 4 处 `icon:` 调用点），上游一旦重构这个链路就会对不上。此时补丁会在**写文件前**抛错中止（升级的 `prepare` 阶段就失败，网关不受影响），按下面「维护提示」改锚点规则，不要用 `--no-icon-patch` 掩盖。

## 六、维护提示

- 换服务名 / 端口 / 目录 / 凭据路径 → 同步改 `scripts/upgrade-gateway.mjs` 顶部常量、`SKILL.md` 第一节表格与 `docs/dev-spec` `08-15`。
- 上游改了发布资产名（不再是 `agent2api-server-windows-amd64.zip`）→ 改 `ASSET_NAME` 常量与本文第二节。
- 上游改了 CDN 发布源（feed 地址、清单字段名、资产直链形态）→ 只改 `remote-common.ps1` 里 `Get-CdnReleaseInfo`；取不到时它会自动回落 GitHub，所以改坏了不会让升级彻底不可用，但会让下载退回慢速路径 —— 改完必须跑 `selftest.ps1` 的 CDN 场景并用只看模式确认元数据仍取得到。
- 上游重构了 `useProviderIcon` 代码形态导致补丁在 `icon-patch` 检查阶段报错 → 只改 `remote-common.ps1` 里 `Invoke-UiIconPatch` 的检查规则 / 锚点正则 / helper 生成，同步补 `selftest.ps1` 场景并跑通；不要在没核对的情况下用 `--no-icon-patch` 掩盖问题。官方将来原生修复了对应子项 → 补丁会自动识别跳过，无需手工改代码；确认全部原生修复后可走升级观察报告里的 `official-already-complete` 结果。
- 上游重构了插件页的图标链路（`script-icons` 导出函数 / import 别名 / `useCallback` 包装 / `icon:` 调用点任一变化）→ 改 `remote-common.ps1` 里 `Get-UiPluginIconResolver` 的语义定位规则与 `Build-UiPluginIconHelperJs` 的回退分支，同步补 `selftest.ps1` 的插件图标场景并跑通。回退表**不要硬编码**：helper 读的是上游自己的 provider → 资源映射表，上游加渠道会自动跟上。
- 网关将来支持了一键更新（服务改回官方 `install-service.ps1` 形态）→ 本技能整体重写，`08-15` 同步。
