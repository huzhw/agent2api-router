# JUNCTION 说明 — router-rule-audit

> 本目录已与全局各端 skill 目录建立 junction，**实时双向同步，改哪边都一样**。

## 位置

| 项 | 路径 |
|----|------|
| 实际目录（F 仓库） | `F:\idea-workspase-skills\agent2api-router\skills\router-rule-audit` |
| 所属仓库 | `F:\idea-workspase-skills\agent2api-router`（本技能不单独建仓，住在仓库的 `skills` 子目录里） |

链接名一律取技能名 `router-rule-audit`，与仓库名 `agent2api-router` 不同，按链接名找，不按仓库名找。

## 指向关系

| 项 | 路径 |
|----|------|
| 全局路径（junction，Claude Code） | `C:\Users\Administrator\.claude\skills\router-rule-audit` |
| 全局路径（junction，DeepSeek Harness） | `C:\Users\Administrator\.dsh\skills\router-rule-audit` |
| 全局路径（junction，Codex） | `C:\Users\Administrator\.codex\skills\router-rule-audit` |
| 全局路径（junction，ZCode） | `C:\Users\Administrator\.zcode\skills\router-rule-audit` |
| 全局路径（junction，Qoder CN） | `C:\Users\Administrator\.qoder-cn\skills\router-rule-audit` |

## 说明

- 五端目录都是指向 F 仓库该目录的 junction，是**同一个目录**，不是副本。
- 修改 F 仓库，全局立刻生效；在全局路径下改文件，F 仓库同步变化。
- 日常维护只改 F 仓库（git 提交推送后全局自动一致），**不需要手动复制同步**。
- 技能内容以本目录的 `SKILL.md` 与 `scripts` 子目录为准；仓库根 README 描述的是 Router 服务本身，不是技能说明。

## 检查是否正常

```bash
cmd /c dir "C:\Users\Administrator\.claude\skills" | findstr router-rule-audit
cmd /c dir "C:\Users\Administrator\.dsh\skills"    | findstr router-rule-audit
cmd /c dir "C:\Users\Administrator\.codex\skills"  | findstr router-rule-audit
cmd /c dir "C:\Users\Administrator\.zcode\skills"  | findstr router-rule-audit
cmd /c dir "C:\Users\Administrator\.qoder-cn\skills" | findstr router-rule-audit
```

正常应显示 5 行 `<JUNCTION>  ...  router-rule-audit`，每端一行。

## 回滚方法（恢复成独立副本）

```bat
rd "C:\Users\Administrator\.claude\skills\router-rule-audit"
rd "C:\Users\Administrator\.dsh\skills\router-rule-audit"
rd "C:\Users\Administrator\.codex\skills\router-rule-audit"
rd "C:\Users\Administrator\.zcode\skills\router-rule-audit"
rd "C:\Users\Administrator\.qoder-cn\skills\router-rule-audit"
```

> 注意：`rd` 不要加 `/s`，否则可能递归进 F 源目录。删除 junction 只删链接，不删 F 源目录。

## 本 skill 特殊差异

- 技能寄居在 `agent2api-router` 仓库的 `skills` 子目录，仓库根没有与本技能同名的独立目录，也没有独立 README。
- 同步守卫按技能名在技能仓根下找同名目录的 README，本技能住在子目录、仓库根没有同名目录，该项报 `ReadmeFileMissing` 属误报，可忽略。
- `scripts` 子目录的 `audit.mjs` 按仓库相对路径调用（见 `SKILL.md` 第二节），从五端任一入口进入都能跑。

最后修改：2026-12-25
