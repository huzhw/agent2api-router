---
name: balance-range-setup
description: Agent2API Router 余额区间限制（迟滞开关）的判定与加规则：先判某渠道该不该配（积分能不能跨天累计、有没有稳定日进账），再估单次消耗 / 日补充 / 有效期定 floor 与 ceil 和备注，最后在管理台「余额区间限制」页选网关来源 sourceId 加渠道并验收。当用户说"给某渠道配余额区间""这个渠道要不要配区间""余额区间的 floor/ceil 怎么定""余额区间限制怎么加""余额区间怎么用"时使用；与 Router 余额读数、网关限制器来源、迟滞标记相关的问答也用它。
---

# 余额区间限制：判定与配置

最后修改：2026-12-28

## 这个技能干什么

余额区间限制（`routing.balanceRange`）是「积分攒到上限 `ceil` 才放量、一直用到下限 `floor` 再停下攒分」的迟滞开关。它**只对能跨天累计、且有稳定进账的渠道有意义**：每日回满型或偶发到账的渠道配了也永远攒不到 `ceil`，等于把该渠道停用。

本技能分四段：判该不该配 → 定 floor / ceil / 备注 → 怎么加（管理台 + 来源怎么选）→ 验收与红线。判定的细则条款在 `docs/dev-spec/04-余额与额度.md` 的 `04-06`～`04-10`。

## 一、先判：这个渠道该不该配（三步查数）

### 第 1 步 积分能不能跨天累计

查 Router 自己的每日积分台账（MySQL `daily_panel.router_credit_daily`，管理台「每日积分」页也看得到）：

```sql
SELECT stat_date, account_id, added, added_kind, used, balance_start, balance_end, checkin_credit
FROM router_credit_daily
WHERE provider = '<渠道id>' AND stat_date >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
ORDER BY stat_date DESC, account_id;
```

判读：

- **余额跨天保留**（`balance_start` 接着上一天的 `balance_end`，逐日能涨）→ 累加型，继续第 2 步；
- **每天回满 / 跨天归零**（例：officeace 每日签到 +50，当天余额归零）→ 每日重置型，**不配**（攒分无从谈起）。
  拿不准就看网关 SQLite `account_credit_snapshots`（`wallet_type='balance:remaining'`）的原始采样曲线：每天截断归零的就是重置型。

### 第 2 步 有没有稳定补充（能不能攒得起来）

- `checkin_credit` / `added` 几乎每天都有固定进账（签到 +N / 天）→ 有稳定补充，能攒；
- 多数天 `added` 为 0、偶发一笔大额（没有固定周期）→ **不配**（攒不出 `ceil`）。

### 第 3 步 估三个数

| 数 | 怎么估 | 数据源 |
|---|---|---|
| 单次消耗（均 / 最高） | 当日 `used` ÷ 当日成功请求数，取近几天的均与最高 | `router_credit_daily.used` ÷ 网关 `requests` 当日成功条数 |
| 日补充量 | 每天固定那笔（签到） | `router_credit_daily.checkin_credit` / `added` |
| 有效期 | 积分多久过期 | 该渠道的积分规则（写进备注） |

## 二、定 floor / ceil / 备注

- **`floor`（停选线）**：起点 = 单次最高消耗 × 1~3，**不打到 0**（0 就永远攒不够）；
- **`ceil`（放量线）**：起点 = 日补充量 × 想攒的天数；「攒满天数 = `ceil` ÷ 日补充量」必须**短于积分有效期**；
- **备注**（页面备注列，`note` 字段）按现行格式写：
  `单次均 X / 最高 Y 分；签到 +Z/天，N 天过期；ceil→floor 约打 A–B 单，攒满约 M 天`
  - A ≈ (ceil − floor) ÷ Y，B ≈ (ceil − floor) ÷ X，M ≈ ceil ÷ Z。

现网 8 个渠道的实例（MySQL `router_setting` 的 `balanceRange`，可作对照）：

| 渠道 | floor | ceil | 备注 |
|---|---:|---:|---|
| meoo | 500 | 1500 | 单次均 260 / 最高约 510 分；签到 +500/天，7 天过期；1500→500 约打 2–4 单，攒满约 3 天 |
| trae | 200 | 1000 | 单次均 2 / 最高 46 分；签到 +50/天（CN +100），31 天过期；1000→200 约打 17–400 单，攒满约 16 天 |
| quwork | 50 | 1000 | 单次均 4.4 / 最高 19 分；签到 +100/天，永久有效；1000→50 约打 50–216 单，攒满约 10 天 |
| autoclaw | 300 | 1500 | 单次均 24 / 最高 72 分；签到 400–600/天，活动 ≤7 天过期；1500→300 约打 17–50 单，攒满约 2–3 天 |
| lobsterai | 100 | 1000 | 单次均 10 / 最高 39 分；签到 +100/天，30 天过期；1000→100 约打 23–87 单，攒满约 10 天 |
| minimax-code | 400 | 2000 | 单次均 4 / 最高 17 分；签到 +400/天，30 天过期；2000→400 约打 94–400 单，攒满约 4 天 |
| workbuddy | 150 | 600 | 单号日上限另由「本地用量保护」限 token；余额攒到 600 放量、掉到 150 停选（窗口 Credits） |
| raccoon-plugin | 100 | 800 | 单次约 100–300 分；Credits 可累计（Daily pool 不计）；800→100 约打 3–9 单（窗口 Credits） |

**公式只是起点**：现网 floor 从「单次最高 × 1」到「单次最高 × 23」都有（meoo 500 ≈ 最高 510 的 1 倍；minimax-code 400 是最高 17 的 23 倍）—— 按该渠道自己的实测分布定，不照抄别的渠道。

## 三、怎么加

### 管理台（入口）

1. 打开管理台 **接入 · Agent2API → 余额区间限制**（深链 `#agent2api/balancerange`）；
2. 打开总开关，设默认 floor / ceil（新加渠道先继承它）；
3. 「渠道规则」区下面下拉选渠道 → 点「添加渠道」；
4. 该行点「编辑」：选**来源（与网关限制器同一套参数）**、填 floor / ceil / 备注 → 确定；
5. 点右上「保存」→ 走 `PUT /api/router/balance-range`（`routingStore` 全量重写 + 版本锁，冲突回 409）。

保存**只写 Router 自己的选路**（MySQL `router_setting` 的 `balanceRange`），不动网关限制器。

### 来源 sourceId 怎么选

- 下拉优先选 **`account`**（总积分）；
- **恒为 0 的分池绝不能选**（例：qwenwork 的 `daily_credits` 恒 0，钱全在 `monthly_credits`）；`local`（本地用量保护）与 `%` 百分比不参与；
- `sourceId` 与网关 `/api/accounts/usage/snapshot` 顶层 `quotaSources` 同源；下拉候选来自 `GET /api/router/balance-range` 的 `sourceOptions`（网关快照没同步到时为空表，先刷新快照，别手造来源 id）。

### 需要把 floor 同步到网关时

只有页面手动点「同步 floor 到网关」才写一次网关（`POST /api/router/balance-range/calibrate`）：只改与所选 `sourceId` 精确匹配的余额跳过组的 `threshold`，不改 `sourceId`、不新建组、不猜组；没有匹配组只在结果里报跳过。停用功能或移除渠道会自动还原本功能写过且未人工改过的网关阈值。

## 四、验收与红线

- 页面「账号区间状态」：读数 ≥ ceil 为「放量中」，余额 ≤ floor 回「攒分中」，读不到读数显示「查询失败·跳过 / 读数缺失·跳过」；接口 `GET /api/router/balance-range` 的 `rows[]` 看 `remaining / armed / blocked / unknown`。
- 读数缺失 / 查询失败判跳过（`blocked: true`、`unknown: true`），**不拿 0 冒充**、保留原放量标记 → `04-06`
- 标记按账号持久化在 `server/data/balance-range.json`，**不跨天清零** → `04-07`
- 来源按 `sourceId` 精确读数（`account` = 总积分），不按 label 抓第一行 → `04-08`
- 不自动写网关限制器；手动同步只改匹配来源组的 `threshold` → `04-09`
- 停用功能 / 移除渠道自动还原网关阈值 → `04-10`
- 攒分停选只是账号门卫，**不放宽换号锁** → `02-15`
