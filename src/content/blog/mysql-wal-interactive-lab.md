---
title: '我让 AI 做了一个能点的 WAL 实验台：UPDATE、断电、重启恢复'
description: '讲 InnoDB 的 WAL，文章看十遍不如点一次：我让 AI 把"一条 UPDATE 经过 Buffer Pool、redo、刷页"做成一个纯静态可交互实验页，能在任意阶段"模拟断电"再"重启恢复"，看三种断电时机的不同结果。附状态机核心代码、node:test 6/6 通过的验证，以及这个实验不模拟什么的边界声明。'
pubDate: 2026-12-08T16:40:00+08:00
category: ai
tags: ['AI实战', 'MySQL', 'InnoDB', 'WAL', '交互实验', '学习方法']
---

# 我让 AI 做了一个能点的 WAL 实验台：UPDATE、断电、重启恢复

> InnoDB 的 WAL（Write-Ahead Logging）我"懂"过很多次：redo 先写、脏页后刷、崩溃恢复重放——每个词都熟，但每次被问"提交成功之后、数据页还没刷盘时断电，重启读到什么"，都得在脑子里现推一遍。
>
> 这次我换了学法：**让 AI 把这条 UPDATE 的执行过程做成一个能点的实验台**——不是给我看一段代码，是给我一页可以一步步走、还能随时"模拟此刻断电"再看"重启恢复"的页面。三种断电时机各点一次，结果分别是 100、120、120——亲手点完，结论不用背也记住了。
>
> 实验台已部署在本站：**[/labs/computer-map/](/labs/computer-map/)**。这篇讲它怎么做的、核心状态机长什么样、测试怎么跑的、以及**它不模拟什么**。

---

## 一、为什么"只讲概念"不够

看一篇讲 WAL 的文章，信息流是单向的：作者说"redo 先持久化，数据页后刷"，你点头。但有几个关键判断，读文章是练不出来的：

- 提交返回成功的那一刻，**什么已经持久化了、什么还没有**？
- 断电发生在"改页后" vs "提交后" vs "刷页后"，恢复结果一样吗？
- "提交成功"和"数据页已落盘"之间是什么关系？（答案：没关系，后者可以早也可以晚）

这些问题本质是**时序判断**，不是概念背诵。读文字永远隔着一层，能点、能亲手触发断电、能看到恢复后状态变化的实验，才真正把"时序"变成肌肉记忆。AI 在这件事上能做的是：**把抽象的状态机，做成一个可视、可交互、可测试的小页面**——不是写博客，是写"实验设备"。

## 二、实验台长什么样

页面是**纯静态 HTML + 原生 JS**，无框架、无依赖、不联网、不连数据库。分两部分：

- **执行地图**：一张分层图，把"Buffer Pool ↔ 文件页缓存"、"InnoDB 数据页 ↔ 虚拟内存页"这些容易混淆的层摆出来，点节点展开释义。地图高亮的是"本步关注的对象"，不是完整硬件跟踪。
- **运行实验**：一条 `UPDATE balance=120 WHERE id=7` 的执行被拆成 5 个阶段，用按钮一步步走，时间线上也可以直接选步。任意阶段都能点「**模拟此刻断电**」→「**重启并恢复**」，看恢复读到的余额；「返回断电前」可以继续对照同一条时间线。

五个阶段：

| 阶段 | 状态 | 此刻断电，重启读到 |
| :--- | :--- | :--- |
| 准备 | 磁盘上 P42 数据页，id=7 余额 100，尚未进 Buffer Pool | — |
| 读页 | P42 读进 Buffer Pool，内存副本和磁盘都是 100 | — |
| 改页 | 内存页改 120 变脏，redo 生成但**只在内存** | **100** |
| 提交 | redo 已持久化，数据页仍是脏页、磁盘仍是 100 | **120（靠 redo 重放）** |
| 刷页 | 脏页写回数据文件，磁盘也是 120 | **120（数据页已是新值）** |

三种断电结果一句话：**改页后断电 = 100（redo 只在内存，不算数）；提交后断电 = 120（redo 落盘了，重启重放）；刷页后断电 = 120（数据页本身就是新值）。**"提交成功"的保证来自 redo 落盘，不是数据页落盘——这就是 WAL 的核心。

## 三、状态机核心代码：PHASE / REDO / recover

整个实验的逻辑收在一个纯函数模块 `mysql-lab.js` 里，UI 只是把状态画出来。关键是三个枚举 + 两个函数：

```javascript
const PHASE = Object.freeze({ RUNNING: "running", OFF: "off", RECOVERED: "recovered" });
const REDO  = Object.freeze({ NONE: "none", VOLATILE: "volatile", DURABLE: "durable" });
const OUTCOME = Object.freeze({ UNCHANGED: "unchanged", REPLAYED: "replayed", ON_DISK: "on-disk" });
```

- `PHASE`：实验当前是"正常运行"、"已断电"还是"已恢复"。
- `REDO`：这条 redo 日志处于哪一档——没有 / 只在内存（volatile，断电即丢）/ 已持久化（durable，断电还在）。
- `OUTCOME`：恢复结果——值没变 / 靠 redo 重放 / 数据页本来就是新值。

`snapshotAt(index, phase)` 是核心：给一个阶段下标和模拟状态，返回此刻的快照。关键实现是先把**断电后磁盘上还留下什么**算出来：

```javascript
function snapshotAt(index, phase = PHASE.RUNNING) {
  const stage = STAGES[index];
  if (phase === PHASE.RUNNING) return { ...stage };

  // 断电瞬间，内存里的东西(bufferPage、volatile redo)全部消失
  const durableState = {
    dataPage: stage.dataPage,                                   // 磁盘上的数据页
    redo: stage.redo === REDO.DURABLE ? REDO.DURABLE : REDO.NONE, // 只有已落盘的 redo 还在
    isCommitAcknowledged: stage.isCommitAcknowledged,           // 客户端是否已收到提交成功
  };
  if (phase === PHASE.OFF) {
    return { ...durableState, bufferPage: null, isDirty: false, active: ["ssd"] };
  }
  return recover(durableState);
}
```

注意 `isCommitAcknowledged`——它表达"客户端已经收到 OK"。在"提交"阶段断电，这个字段已经是 `true`：用户视角事务已经成功，恢复必须还给他一个成功过的结果，这正是 redo 要兜底的承诺。

恢复函数就是 WAL 定义本身：

```javascript
function recover(durableState) {
  // 有持久化 redo 且数据页还没到新值 → 需要重放
  const isReplayNeeded =
    durableState.redo === REDO.DURABLE && durableState.dataPage !== NEW_BALANCE;
  if (isReplayNeeded) {
    return { ...durableState, bufferPage: NEW_BALANCE, isDirty: true, balance: NEW_BALANCE,
      outcome: OUTCOME.REPLAYED };
  }
  // 否则直接读数据页的值（要么本来就是 120，要么根本没改过）
  return { ...durableState, bufferPage: durableState.dataPage, isDirty: false,
    balance: durableState.dataPage,
    outcome: durableState.dataPage === NEW_BALANCE ? OUTCOME.ON_DISK : OUTCOME.UNCHANGED };
}
```

判断条件就一行：`redo === DURABLE && dataPage !== NEW_BALANCE`。**这是 WAL 的不变量——redo 落盘是恢复的充分条件；数据页新旧决定需不需要重放。**

## 四、边界声明：这个实验**不模拟**什么

一个实验台的可信度，一半来自"它模拟对了什么"，另一半来自"它明确没模拟什么"。这个实验的边界写在 README 里，我原样列出来（这些都是真实系统里会被问的点，但故意不在这儿演示）：

- **固定 `innodb_flush_log_at_trx_commit=1`**：即"提交时 redo 必落盘"。换成 0 或 2，提交后那瞬间断电的语义就变了——这是另一个实验。
- **不模拟 binlog**：主从复制、两阶段提交（redo prepare + binlog + redo commit）都不在这个模型里。
- **不模拟未提交事务的回滚**：断电时若有未提交事务，真实恢复要做 undo——这里只演示已提交路径。
- **不模拟部分写（torn page）**：真实 InnoDB 有 doublewrite buffer 处理半页写，不在演示范围。
- **不模拟并发**：单事务、单页，没有并发读写和锁。
- **不模拟具体 I/O 调度**：真实系统的数据页可以在提交前或提交后刷，取决于调度和 checkpoint 机制；实验只挑"提交后刷"这一种时序演示，但明确告诉用户这只是其中一种。

加粗一句：**真实 InnoDB 的数据页可能在提交之前、提交之后任意时刻被刷盘，取决于后台调度；关键在于不论刷没刷，只要 redo 落了盘，已提交的修改就丢不了——这就是 WAL。**

## 五、让 AI 把状态机写成"可测试的模型"，而不是一坨 DOM

这个实验台最值得说的不是 UI，是**把 WAL 逻辑写成纯函数模型，UI 只负责渲染**。`mysql-lab.js` 不碰 DOM，`snapshotAt` / `recover` 是纯函数，输出就是状态快照；`app.js` 拿快照去改 CSS 高亮和文案。

这样做换来两个东西：

1. **逻辑可测试**。下面这段 `node:test` 直接用 Node 自带测试框架（`node --test`，不需要 jest/mocha）验三种断电：

```javascript
const test = require("node:test");
const { PHASE, REDO, OUTCOME, snapshotAt } = require("./mysql-lab.js");
const UPDATE = 2, COMMIT = 3, FLUSH = 4;

test("在演示的提交前中断点断电，重启仍读到旧值", () => {
  const off = snapshotAt(UPDATE, PHASE.OFF);
  assert.equal(off.redo, REDO.NONE);                 // volatile redo 断电即丢
  const recovered = snapshotAt(UPDATE, PHASE.RECOVERED);
  assert.equal(recovered.balance, 100);
  assert.equal(recovered.outcome, OUTCOME.UNCHANGED);
});

test("提交成功不要求磁盘数据页已更新；重启后用 redo 找回新值", () => {
  const off = snapshotAt(COMMIT, PHASE.OFF);
  assert.equal(off.isCommitAcknowledged, true);      // 客户端视角已提交
  assert.equal(off.dataPage, 100);                   // 但磁盘还是旧值
  const recovered = snapshotAt(COMMIT, PHASE.RECOVERED);
  assert.equal(recovered.balance, 120);
  assert.equal(recovered.outcome, OUTCOME.REPLAYED); // 靠 redo 重放
});

test("数据页刷写完成后，不必重放这次修改", () => {
  const recovered = snapshotAt(FLUSH, PHASE.RECOVERED);
  assert.equal(recovered.balance, 120);
  assert.equal(recovered.outcome, OUTCOME.ON_DISK);  // 数据页本来就是新值
});
```

我在本地跑了一次 `node --test mysql-lab.test.js`，**6/6 通过**（输出里 `tests 6 / pass 6 / fail 0`）。模型层面的正确性不需要打开浏览器就知道——这对 AI 写的代码尤其重要：它写的状态机如果逻辑错了，点出来的"恢复结果"也是错的，测试是兜底。

2. **可复现、可扩展**。`snapshotAt` 是纯函数，意味着"断电"这个动作不改变原有步骤——你可以先走到"提交"，断电、恢复、看一眼，再"返回断电前"继续对照，时间线是可回放的。以后想加 binlog、加未提交回滚，也是往 `STAGES` 和 `recover` 里加分支，不动 UI。

## 六、怎么让 AI 给你做这种实验

最后给几条实操建议（如果你也想让 AI 给自己做一个类似的"能点的实验"）：

- [ ] **先让 AI 把状态机/不变量写成纯函数**（不碰 DOM、不碰网络），再用一层壳做渲染——逻辑层和表现层分开，这是可测试的前提。
- [ ] **要求"可交互的破坏性操作"**：断电、kill、断网——只在模拟层发生，不影响真实环境；按钮文案直接写"模拟此刻断电"。
- [ ] **让 AI 把"不模拟什么"显式写出来**：参数固定值、忽略的并发/回滚/部分写——没有这个边界声明，实验台可能被误读成"真实系统的完整行为"。
- [ ] **用 Node 自带 `node:test` 写状态断言**，不引入测试框架，跑 `node --test` 就行——结果要截图或贴输出进文章，别光说"应该对"。
- [ ] **核心不变量写成一行可断言语句**（如 `redo === DURABLE && dataPage !== NEW`），别藏在 UI 逻辑里。
- [ ] **要求"断电后可回放"**：模拟动作不产生副作用，能回到断电前继续，方便反复对照。

---

实验台在 [/labs/computer-map/](/labs/computer-map/)，浏览器直接打开，不用装任何东西。点"运行实验"，走到"提交"那一步，点"模拟此刻断电"→"重启并恢复"，看余额变 120——这一下比读十篇 WAL 文章都记得住。
