---
title: '十个 AI CLI 共用一套规则：从复制漂移到单一来源 + 软链'
description: '本机装了十个 AI CLI，全局规则同一段文字被手工复制在 8 个文件里，改一次要同步 8 处，已经开始漂移：有的文件是几个月前的旧副本，有的时区写错，有的一次会话同一段规则被加载 3 遍。今天把它改成一份单一来源 + 9 个软链入口，写个脚本做链接和校验。如实记录踩的坑：有的工具会回写、有的有字符上限、有的原子 rename 会把软链替换成普通文件。'
pubDate: 2026-12-08T16:20:00+08:00
category: ai
tags: ['AI实战', '工程化', 'CLI', 'AGENTS.md', '配置管理']
---

# 十个 AI CLI 共用一套规则：从复制漂移到单一来源 + 软链

> 本机装了十个 AI CLI（Claude Code、Codex、opencode、Gemini CLI、Antigravity、Kimi Code、Grok、Kiro、Copilot CLI、Hermes，外加 Devin）。每个工具都读自己的"全局规则"文件，而我的规则——中文输出、新加坡时区、CodeGraph 优先、浏览器地址怎么处理——是同一份。
>
> 过去这份规则靠**手工复制**存在于 8 个文件里。今天把它改成：**一份单一来源 `~/.agents/AGENTS.md`，9 个入口全部软链指过去**。这篇记录改造前有多乱、软链方案踩了哪些坑、怎么验证的。所有路径用 `~` 表示，不写内部信息。

---

## 一、改造前：8 份复制，4 种漂移

同一段"浏览器地址处理"规则，我之前复制在这 8 个位置：

- `~/.claude/CLAUDE.md`（Claude Code）
- `~/.codex/AGENTS.md`（Codex）
- `~/.config/opencode/AGENTS.md`（opencode）
- `~/.gemini/GEMINI.md`（Gemini CLI / Antigravity）
- `~/.cursor/rules/` 下的一个 `.mdc`（Cursor rule）
- `~/.kiro/steering/` 下的一个 `.md`（Kiro steering）
- `~/.hermes/SOUL.md`（Hermes）
- `~/AGENTS.md`（home 工作区说明里又贴了一份）

改一次规则要同步 8 处，靠人（或 agent）记着同步。漂移已经发生了，随便列几个：

- **措辞分叉**：某天 17:31 的一次会话里，旧措辞还是"没有 skill 时默认用 Chrome，有 MCP 用 MCP 否则 osascript"；到 17:46 这段被手工改成新措辞，并同步到了 8 处——是同步了，但下次再改呢？
- **整段缺失**：Kimi 的全局文件是几个月前从 Claude 导入的旧副本，只有 CodeGraph 一段，缺中文输出、时区、浏览器等大半规则。
- **事实错误**：Gemini 的文件里时区写的是 `Asia/Shanghai`，和其他工具统一的新加坡时区（UTC+8，写文件要带正确时间戳的场景会出错）冲突；里面还混着个人信息。
- **重复加载**：Devin 的一次会话里，同一段浏览器规则被加载了 **3 次**——`~/.claude/CLAUDE.md` 一份、Cursor rule 一份、`~/AGENTS.md` 又一份。浪费 context，也让"改哪份算数"变成糊涂账。
- **标记块被手删**：我的规则生成器 ai-workbench 往 CLAUDE.md 里写的块用 `<!-- WORKBENCH:START -->`/`END` 包着，某次手工编辑时把标记删掉了，下次 sync 就会在文件末尾再追加一整块——重复内容就是这么来的。
- CodeGraph 优先那段规则复制了 4 份。

一句话：**不是规则没写，是"同一份规则"这个事实没被代码保证**。手工同步 8 份，漂移只是时间问题。

## 二、先摸清：每个工具到底读哪个入口

改造前我先把各家"全局规则入口"列成表，这一步比写脚本重要——**入口规则不同，方案就不能一刀切**：

| 工具 | 入口 | 备注 |
| :--- | :--- | :--- |
| Claude Code | `~/.claude/CLAUDE.md` | |
| Codex | `~/.codex/AGENTS.md` | |
| opencode | `~/.config/opencode/AGENTS.md` | 没有时会回退读 `~/.claude/CLAUDE.md` |
| Gemini CLI / Antigravity | `~/.gemini/GEMINI.md` | |
| Kimi Code | `~/.kimi-code/AGENTS.md` | |
| Grok | `~/.grok/AGENTS.md` | 单文件有字符上限 |
| Kiro | `~/.kiro/steering/AGENTS.md` | `AGENTS.md` 名字会被始终加载 |
| Copilot CLI | `~/.copilot/copilot-instructions.md` | |
| Hermes | `~/.hermes/SOUL.md` | 这是"身份/人设"槽位，不是规则槽位 |
| Devin | `~/.config/devin/AGENTS.md` + `~/.claude/CLAUDE.md` | **同时读两个**，还读 Cursor rules 和祖先目录 AGENTS.md |
| Cursor | `~/.cursor/rules/*.mdc` | 规则需要 frontmatter（`alwaysApply` 等） |

几个关键结论：

- **Devin 不加链接**。它会同时读 `~/.config/devin/AGENTS.md` 和 `~/.claude/CLAUDE.md`——如果两个都指到同一份，规则就加载两遍。做法：只让 `~/.claude/CLAUDE.md` 是软链，Devin 通过它读到源文件；`~/.config/devin/AGENTS.md` 不建。
- **Cursor 不链正文**。它的 `.mdc` 需要 frontmatter 才能被识别为规则。做法：建一个带 `alwaysApply: true` frontmatter 的**指针规则**，正文只写"去 `~/.agents/AGENTS.md` 读"，不链接文件本体。
- **Kiro 删重复**。`~/.kiro/steering/` 下原来有另一份重复的浏览器规则 `.md`，直接移走，留一个 `AGENTS.md` 软链。
- **`~/AGENTS.md` 降级**。它本来是 home 工作区的仓库说明，但末尾混贴了一份全局规则。把全局段删掉，开头改成"全局规则去 `~/.agents/AGENTS.md`，本文件只讲这个工作区"。
- **个人信息不进共享文件**。`~/.agents/AGENTS.md` 会发给所有模型厂商，个人信息（姓名、账号、内网地址）一律不放。

## 三、方案：一个源文件，9 个软链，一个脚本

```
~/.agents/AGENTS.md          ← 唯一来源，约 4900 字符
~/.agents/link-rules.sh      ← 链接/校验脚本
~/.agents/backup/<ts>/       ← 每次执行前的自动备份
```

`link-rules.sh` 内置入口清单，三种模式：默认备份+建链、`--check` 只校验、`--dry-run` 只打印。核心片段（实际脚本）：

```bash
#!/usr/bin/env bash
set -u
SRC="$HOME/.agents/AGENTS.md"
BACKUP_ROOT="$HOME/.agents/backup"
ENTRIES=(
  ".claude/CLAUDE.md" ".codex/AGENTS.md" ".config/opencode/AGENTS.md"
  ".gemini/GEMINI.md" ".kimi-code/AGENTS.md" ".grok/AGENTS.md"
  ".kiro/steering/AGENTS.md" ".copilot/copilot-instructions.md"
  ".hermes/SOUL.md"
)
is_link_to_src() { [ -L "$1" ] && [ "$(readlink "$1")" = "$SRC" ]; }

# --check：每个入口必须是指向源文件的软链，且源文件存在
# 默认：已正确则 SKIP；否则把原文件 mv 到 backup/<ts>/<相对路径>，再 ln -s
```

执行逻辑（默认模式）：对每个入口，`is_link_to_src` 通过就跳过；否则把已有的文件或软链 `mv` 到 `~/.agents/backup/<YYYYmmdd-HHMMSS>/` 下保留相对路径（例如 `backup/<ts>/.codex/AGENTS.md`），父目录不存在就创建，然后 `ln -s "$SRC" "$path"`。脚本全程用 `$HOME`，不写死用户路径。

先在假 HOME（`HOME=$(mktemp -d)`）里造了普通文件、错误软链、缺失入口跑了一遍，确认备份、链接、`--check` 行为都对，才对真实 HOME 执行。

执行后 `--check` 输出（实际结果，`/Users/<me>` 换成 `~` 展示）：

```
OK   ~/.claude/CLAUDE.md -> ~/.agents/AGENTS.md
OK   ~/.codex/AGENTS.md -> ~/.agents/AGENTS.md
OK   ~/.config/opencode/AGENTS.md -> ~/.agents/AGENTS.md
OK   ~/.gemini/GEMINI.md -> ~/.agents/AGENTS.md
OK   ~/.kimi-code/AGENTS.md -> ~/.agents/AGENTS.md
OK   ~/.grok/AGENTS.md -> ~/.agents/AGENTS.md
OK   ~/.kiro/steering/AGENTS.md -> ~/.agents/AGENTS.md
OK   ~/.copilot/copilot-instructions.md -> ~/.agents/AGENTS.md
OK   ~/.hermes/SOUL.md -> ~/.agents/AGENTS.md
```

## 四、踩的坑：软链不是"链上就完事"

软链方案比想象的多一些坑，按类型记：

**1. 重复加载**。同一个模型可能从多条路径读到同一份规则：Devin 会同时读 `~/.config/devin/AGENTS.md` 和 `~/.claude/CLAUDE.md`。解决：分清"谁是主入口"，只在主入口链，其余靠引用文本。反过来也一样——`~/AGENTS.md` 里贴的重复全局段必须删，否则和 `~/.claude/CLAUDE.md` 里的同一段一起被加载。

**2. 格式依赖 frontmatter**。Cursor 的 `.mdc`、很多项目级规则文件都要求头部有 frontmatter 才会被当规则加载。这种入口不能直接把正文软链过去（软链只带了纯 Markdown，没有 `.mdc` 的元数据），要改成"指针文件"。

**3. 长度上限**。Grok 的单文件规则有字符上限。源文件不能无限长——**源文件本身要精简成"核心规则 + 指针"，细节按主题拆到 `~/.agents/` 下的其他文件里，靠"用到再读"加载**。这次源文件压到约 4900 字符，长细节（比如某平台的具体操作手册）全部外置。

**4. 工具会回写**。这是最容易忽略的一类：

- Gemini 的 `save_memory` 会把"记住的事"追加到 `GEMINI.md`——经软链就直接改到了源文件，而且追加的内容可能带个人信息。
- CodeGraph 之类的工具会自己管理文件里的标记块。
- ai-workbench 用 `write_text` 写回，跟随软链写回源文件——这次正好利用它把 WORKBENCH 块和源文件对齐。

结论：**共享文件默认只该被"读"，一旦某工具往入口写，写的就是所有人的源文件**。要逐个检查工具的"记忆/保存"行为，必要时把可写文件单独放。

**5. 原子 rename 会拆链**。有些工具写文件用"写临时文件 + rename 覆盖"的方式，rename 会把软链**替换成一个普通文件**——链接断掉，下次 `sync` 又开始往普通文件里写，漂移到重生。这就是为什么必须有 `--check`：定期跑一遍，哪个入口变回普通文件立刻发现，重跑脚本恢复。

**6. 语义不同**。Hermes 的 `SOUL.md` 定位是"人设/身份"，不是规则手册——把整套规则链过去是强行复用，只是当前可行；将来 Hermes 体系完善，可能要拆"身份"和"规则"两份。项目级的 `CLAUDE.md` vs `AGENTS.md` 命名差异同理，这次不处理。

## 五、验证：三层证据

**第一层：`--check` 全 OK**，上面贴过。

**第二层：Devin 实际读到的规则**。在 `~/work/workspace` 下跑 `devin rules list`，看条目：旧的重复规则（`.cursor/rules/internal-systems.mdc`、kiro 那份 `.md`）消失了，`~/.claude/CLAUDE.md` 和 `~/.cursor/rules/global-rules.mdc` 都在列——链路被识别。

**第三层：端到端问答**。在 `/tmp` 空目录（避免读到项目规则）里，逐个 CLI 用非交互模式问："你的全局规则里，'唯一来源'写的是哪个文件路径？只输出路径。"期望答 `~/.agents/AGENTS.md`。结果如实记录：

| CLI | 结果 | 说明 |
| :--- | :--- | :--- |
| Codex | ✅ 答对 | `~/.agents/AGENTS.md` |
| opencode | ✅ 答对 | `~/.agents/AGENTS.md` |
| Kiro (v2) | ✅ 答对 | `~/.agents/AGENTS.md` |
| Copilot | ✅ 答对 | `~/.agents/AGENTS.md` |
| Claude | ⏭ 跳过 | 订阅额度问题，没问到模型 |
| Kimi | ⏭ 跳过 | 模型侧无可用实例（400） |
| Grok | ⏭ 跳过 | 凭证过期（401） |
| Hermes | ⏭ 跳过 | provider 无可用凭证 |
| Gemini | ⚠ 超时 | `-p` 正确但 120s 无输出 |

4 个能回答的全答对；剩下的是凭证/额度类环境问题，与链接无关。不夸大成"全部验证通过"。

**第四层：生成器回写一致**。`ai-workbench` 的 `wb sync` 生成 `CLAUDE.md` 后，`WORKBENCH:START..END` 块（去掉时间戳注释）和 `~/.agents/AGENTS.md` 里对应区间 diff 完全一致——生成器写回链路没坏。

## 六、顺带说：ai-workbench 这套东西是怎么想的

`~/.agents/AGENTS.md` 里的规则条目不是我手敲的，是一个还在演进的小原型 `ai-workbench`（v0.2，目前只适配 Claude）生成的。它的设计思想可以独立成立，给想自建的人参考：

- **条目化**：每条规则一个 Markdown 文件，头部带 frontmatter（标题、类型、scope、visibility、加载方式、索引提示）。不是"一个大文件往死里长"。
- **scope 和 visibility 分开**：作用域分 global / org / domain / project / task / tool；可见度分 public / internal / private。一个条目标"global + private"，意思是"所有 AI 工具都加载、但只能进私有上下文"；标"project + internal"就只进指定项目。规则天然分级，不用靠自觉。
- **生成物不手改**：生成出来的 `CLAUDE.md`/`AGENTS.md` 有 `WORKBENCH:START/END` 标记，标记之间的内容由生成器管；手改会被下次 sync 覆盖（这次修的就是标记被手删的问题）。
- **lint / sync / stale 三个命令**：lint 检查条目规范（frontmatter、禁止硬编码 IP/凭证之类），sync 生成入口文件，stale 提示哪些条目该复习/过期。
- **按需加载索引**：pitfall/reference 类条目不直接塞给模型，只在全局文件里放"关键词 → 文件"的索引，模型用到关键词再读全文——把"加载"做成两层。
- **能探测的事实不手写**：本机 IP、JDK 版本、脚本路径这类"跑个命令就知道"的事实，规则里只写"去哪查"，不写死值——写死就会过期。
- **AI 写草稿、人审核入库**：新条目可以是 AI 起的草稿，但必须人看过再进库；入库即"定稿"，模型以后引用的是审核过的版本。

这套东西还在原型阶段，但它的核心判断我觉得是对的：**规则是"管理出来的"，不是"写出来的"**。

## 七、多 CLI 规则统一检查清单

如果你也想把自己多个 AI CLI 的规则收一份，按这个顺序过一遍：

- [ ] **先列入口表**：每个工具读哪个文件、需不需要 frontmatter、有没有上限、会不会回退——不要假设都叫 `AGENTS.md`。
- [ ] **定一个唯一来源**，路径用 `~` 或 `$HOME`，不写死用户名。
- [ ] **区分"主入口"和"指针入口"**：会同时读多个文件的工具（如 Devin）只链一个，另一个靠引用文本；需要 frontmatter 的（Cursor）用指针文件。
- [ ] **共享文件不放个人信息**——它会被发给所有模型厂商。
- [ ] **源文件精简成"核心 + 指针"**，细节外置，应对有字符上限的工具。
- [ ] **排查每个工具的"写"行为**：`save_memory`、自动追加、管理标记块——软链会把"写入口"变成"写源文件"。
- [ ] **警惕原子 rename 写**：写脚本时保留 `--check` 模式，定期跑，发现链接被替换成普通文件就重链。
- [ ] **每次变更前自动备份**原文件到带时间戳的目录，保留相对路径。
- [ ] **验证要三层**：链接状态、工具实际加载列表（`devin rules list` 之类）、端到端问一次。能答对才敢说通了。
- [ ] **生成器（如果有）的标记块别手删**；手删了会让下次 sync 追加重复块。

---

改造完的状态：`--check` 9 行全 OK，`devin rules list` 干净，4 个能答的 CLI 都答对。剩下的凭证/超时问题明天再处理，但**"只有一份规则"这件事，从今天起是被脚本保证的，不是靠我记着**。
