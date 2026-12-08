---
title: '一次请求慢了，先把这 80 毫秒拆开：fork、排队、GC、锁等待与堆外内存'
description: '接口超时最常见，也最常被乱猜。复盘一套我自己反复用的方法：把请求的开始/结束时间和系统事件区间（fork、GC STW、锁等待、队列等待、下游调用）对齐到同一条时间轴，重叠多少最多解释多少。五个演练场景串下来：Redis BGSAVE 的 fork、CompletableFuture cancel 不中断、GC 暂停、锁内计算、容器 137 但堆没涨。附症状→证据→可下结论条件的决策表和 JVM 上线前参数清单。'
pubDate: 2026-12-08T16:10:00+08:00
category: engineering
tags: ['性能排查', 'Redis', 'JVM', 'GC', '线程池', '容器', '方法论']
---

# 一次请求慢了，先把这 80 毫秒拆开：fork、排队、GC、锁等待与堆外内存

> 接口超时是后端最常见的告警，也是最常被"猜"着处理的一类问题：看到 Redis 慢就换 Redis，看到 GC 就调堆，看到线程池满就加线程。大部分时候猜不对，因为**慢的那 80 毫秒到底花在哪，没人拆开看过**。
>
> 这篇讲一个我自己反复用的方法：**时间轴对齐**。把请求的"开始 → 结束"区间，和系统里各个候选事件的区间（fork、GC STW、锁等待、队列等待、下游调用）放到同一条时间轴上。一个事件和慢请求的重叠有多长，它最多只能解释这么长的延迟——这是上限，不是结论。再结合基线对比、积压、错误率，才能说"原因是它"。
>
> 下面用五个演练场景把方法走一遍：Redis 的 fork、线程池排队、GC 暂停、锁等待、容器 OOMKilled。数字都是演练和示例口径，不是任何生产事实；方法是可以直接搬走的。

---

## 一、方法：一条时间轴，三条纪律

慢请求排查时手里通常有一堆"看起来像原因"的指标：CPU 飙了一下、GC 日志有一条暂停、Redis `slowlog` 有几条记录、下游有个超时。问题出在把这些指标当结论用。

时间轴对齐的做法很朴素：

1. **先钉死请求区间**。拿到这次慢请求的精确开始时间 `t0` 和结束时间 `t1`（接入层日志、APM trace、网关日志都行），算出实际耗时 `D = t1 - t0`。
2. **把候选事件换算成同一时钟下的区间**。fork 的开始/结束、GC STW 的暂停区间、锁等待的开始/释放、队列里等待的时长、下游调用的发出/返回，全部换算成 `[t0, t1]` 坐标系下的线段。注意时钟源要一致，跨机器对齐要小心 NTP 漂移。
3. **重叠即上限**。某事件区间和 `[t0, t1]` 的重叠长度是 `d`，它最多解释 `d` 毫秒的延迟。`d` 远小于 `D` 时，它就不是主因——不管它看起来多"异常"。

三条纪律：

- **单个指标不能定因**。看到 `latest_fork_usec` 很大，只能说明 fork 慢，不能说明它拖慢了这次请求——除非它和请求区间重叠。
- **要有基线**。fork 平时也要花 20ms，那这次 20ms 的 fork 就不是异常；GC 暂停平时每分钟一次、这次恰好撞上，要看的是命中率和量级。
- **看伴随信号**。真正定因的那条路，往往伴随积压（队列变长）、降级（下游错误率）、形态变化（暂停突然变长）。孤立的"一次重叠"说服力弱。

下面五个场景，每个都先用错误思路走一遍，再用时间轴对齐走一遍。

---

## 二、场景一：Redis 的 GET 慢了，slowlog 里却是空的

**现象**：一次 `GET` 耗时 80ms，平时 <1ms。查 `SLOWLOG GET`，这次调用根本没出现。

slowlog 只记录**命令执行本身**的耗时，不记录排队时间。Redis 是单线程执行模型，命令在事件循环里排队，排队那 79ms 在 slowlog 里完全隐形。这是第一个要刻进脑子的事实：**slowlog 为空不等于 Redis 没问题，只等于"执行阶段"不慢。**

把时间轴拆开，请求在 Redis 侧的耗时 = 排队等待 + 执行 + 网络往返。执行部分 slowlog 已经排除了，剩下排队。排队等什么？最常见的是等一个耗时操作占着主线程。查 `INFO persistence` 里的 `latest_fork_usec`：演练场景里假设它约 45000（45ms），而 `rdb_bgsave_in_progress:1`，BGSAVE 的 `fork()` 恰好落在请求区间内。

为什么 fork 会阻塞主线程几十毫秒？`fork()` 要复制父进程的页表（不是复制数据本身，靠写时复制），内存越大页表越大，fork 期间主线程完全停摆。大实例（几十 GB）fork 花几十毫秒很正常，撞上就是一批请求集体 +40ms。

对齐之后下结论的条件：fork 区间覆盖请求区间、覆盖长度和超出部分同量级、且平时无 BGSAVE 时请求正常。三条都满足，才算"这次慢是 fork 拖的"。

**怎么改**：

- 排错峰：把 BGSAVE/AOF rewrite 挪到低峰，主从架构下尽量让从节点做持久化。
- 删除大 key 别用 `DEL`：`DEL` 一个大 Hash 是同步释放全部内存，同样卡住主线程。用 `UNLINK`（异步删除），或开 lazy-free（`lazyfree-lazy-server-del`、`lazyfree-lazy-expire` 等）让释放动作交给后台线程。
- 大 key 本身要治理：一个几十万 field 的 Hash，无论是 fork 写时复制放大、还是删除释放、还是 `HGETALL`，都是雷。

**这场景的教训**：慢日志是"执行耗时"日志，不是"端到端耗时"日志。凡是有单线程排队模型的组件（Redis、某些单线程代理、单 consumer 的队列），排队时间都是隐形开销，得从队列深度、等待指标、上下游时钟差去找。

---

## 三、场景二：cancel(true) 并没有取消任何东西

**现象**：一段编排代码用 `CompletableFuture` 并发调三个下游，`get(80, MILLISECONDS)` 超时后 `cancel(true)`，自以为做了超时控制。演练场景下压测：下游一慢，整个接口线集体 80ms 超时，线程池却显示并不忙——不对，再细看，是**专用线程池被占满了**。

先看代码的坑在哪：

```java
CompletableFuture<String> f = CompletableFuture.supplyAsync(() -> {
    return httpClient.get(url);          // 同步阻塞调用
}, dedicatedPool);

String r;
try {
    r = f.get(80, TimeUnit.MILLISECONDS);
} catch (TimeoutException e) {
    f.cancel(true);                      // 并不会中断正在跑的 supplier
    r = "fallback";
}
```

`cancel(true)` 的语义要看清：它把 `CompletableFuture` 标记为取消，让 `get()` 立即抛 `CancellationException`；但**它不会去 interrupt 那个正在池子里跑 supplier 的线程**。`supplyAsync` 的包装任务已经在执行了，线程继续阻塞在 `httpClient.get(url)` 上，直到下游自己超时（SocketTimeout 可能是 3s、30s）。

于是出现经典的"假超时"：上游 80ms 就返回降级结果了，但池子里的线程还被白占 2.9 秒。下游一抖，专用池 `corePoolSize` 个线程全被卡死，新任务全进队列——**超时控制完全失效，超时被"排队时间"放大了**。

时间轴对齐在这儿的用法：这次请求慢的 80ms 里，`get` 等了 80ms，但真正的问题是队列里还有几百个任务排队，它们每个都要等到某条线程被释放。画出来是：请求区间里"队列等待"一段特别长，"实际执行"反而短。线程池监控（active count、queue size、reject count）和下游 RT 曲线一对照，因果就清楚了。

**怎么改**：

- 超时要下推到 IO 层：`httpClient` 的 connect/read timeout 必须小于上游预算，cancel 只是兜底不是手段。JDK 8 里 `CompletableFuture` 没有 `orTimeout`（那是 9+ 的 API），超时只能靠 `get(timeout)` 加底层超时。
- 池子要按下游隔离：一个慢下游不应该占满处理所有下游的公共池。
- 队列要有上限且可观测：无界队列 = 把 OOM 和长尾藏起来；`RejectedExecutionHandler` 至少要打日志和指标。
- 排队时间要纳入排查口径：和 Redis 一样，线程池的 queue wait 也是隐形耗时。

---

## 四、场景三：GC 暂停和请求区间对齐

**现象**：一条请求慢 80ms，GC 日志里这段时间正好有一条 `Total time for which application threads were stopped: 0.0621 seconds`。

这是不是就定案了？**差一步。** STW 暂停 62ms，和 80ms 同量级、区间重叠——上限成立。但还要回答两个问题：

1. 这次暂停是**偶发还是常态**？如果每分钟一次 60ms 的 Full GC，那今天所有请求都在轮流倒霉，这是"系统性问题"不是"这一次的问题"。
2. 暂停发生在请求的哪一段？如果慢的是排队等锁的 70ms，GC 的 62ms 恰好落在其中，它解释了大部分；但如果 GC 落在请求区间之外，或者只覆盖 10ms，那剩下 70ms 另有其因。

排查时要看的配套证据：

- **分配速率**：老年代增长曲线的斜率。分配速率高（比如每次请求序列化一个大 List），Young GC 频率跟着涨，STW 命中请求的概率也涨。
- **live set（存活集）**：Full GC 后老年代水位。水位贴顶（比如 -Xmx 的 90%）说明每次 Full GC 都只能回收一点点，很快又满，进入"GC 趋避"模式——CPU 全花在 GC 上，业务线程被反复停。
- **GC 日志口径**：`-XX:+PrintGCApplicationStoppedTime` 打出的是**所有** STW 原因（GC、偏向锁撤销、JVMTI 操作等），不要默认都是 GC。

一条经验：**如果 GC 日志里暂停频率和慢请求命中率对不上（慢请求远多于暂停次数），GC 就不是主因**，回去看锁和下游。

---

## 五、场景四：锁等待——BLOCKED 线程说什么，以及锁里算了 70ms

**现象**：一个写接口偶发慢。`jstack` 拉一把，几十个线程 `BLOCKED` 在同一把监视器锁上：

```java
"http-nio-8080-exec-42" #97 daemon prio=5 BLOCKED on java.util.HashMap@6f4a2c10
    - waiting to lock <0x00000006f4a2c10> (a java.util.HashMap)
    at com.example.ConfigService.refresh(ConfigService.java:88)
```

而持锁线程在锁里做的事情是：**读文件、解析、重建整个配置表，70ms**。锁本身不是坏东西，坏的是锁的"持有时间 × 竞争度"。70ms 的持锁时间，意味着这段时间内所有竞争者排队等满——时间轴上就是一串请求区间和同一个"锁被持有"区间重叠。

排查要点：

- `BLOCKED on <addr>` 里的监视器地址可以把"谁在等谁"串成链；持锁线程的栈顶就是计算现场。
- 注意**死锁闭环**：`BLOCKED` 链成环就是死锁，`jstack` 会直接报 `Found one Java-level deadlock`。时间轴上的表现是请求永远不结束，不是慢 80ms。
- 等锁 vs 慢锁要分清：请求慢是因为"等锁等了很久"还是"拿到锁后自己干得慢"，`jstack` 连续抓 2～3 把能看出（等锁的栈一直在 `waiting to lock`，干活的栈在动）。

**怎么改**（这个模式的通用修法）：

- **把计算移出锁**。这是最核心的手法：读快照 → 在锁外构建新对象 → 写回时做**版本校验 + 原子提交**。

```java
// 错误：全程持锁
synchronized (config) { config = parse(load()); }

// 改法：锁外构建，锁内只校验+换引用
Config newCfg;
Config cur;
do {
    cur = configRef.get();                 // volatile / AtomicReference
    newCfg = parse(load(cur.version));     // 锁外重活
} while (!configRef.compareAndSet(cur, newCfg));  // CAS 提交
```

写回时校验版本，发现被改过就重来或丢弃，**临界区只剩一次引用替换**。

- 锁粒度：能分片分片，能 `ConcurrentHashMap` 就别 `synchronized` 大 Map。
- 读多写少：`ReadWriteLock` / `StampedLock`（JDK 8）或不可变快照。
- 持锁期间绝不打 IO、不调下游、不打大日志——这一条能挡住一大半"锁内 70ms"。

---

## 六、场景五：容器 exit code 137 / OOMKilled，但堆根本没涨

**现象**：容器定期被 `OOMKilled`（exit 137），`-Xmx` 设得不大，堆监控也没涨，容器内存却一路爬到限额。

这是"堆外"专场。cgroup 的内存口径和 JVM 的 `-Xmx` 口径完全不是一回事：cgroup 算的是进程 RSS（anon 匿名页 + file 文件页），JVM `-Xmx` 只管 Java 堆。堆外要算的有：DirectByteBuffer、线程栈、代码缓存、GC 内部、JNI、文件页缓存映射。

**演练场景的主犯通常是 DirectByteBuffer**：

- Netty、gRPC、NIO 大量使用直接内存。`-XX:MaxDirectMemorySize` 默认 0（≈ 等于 `-Xmx`），意思是"和堆一样大"——`-Xmx 2g` 的进程最坏可能吃 4g 加一堆非堆开销，容器限额 3g 就必死。
- `DirectByteBuffer` 的回收依赖 `Cleaner` 被 GC 触发或 `System.gc()`；分配快于回收时会抛 `OutOfMemoryError: Direct buffer memory`——但**这是 Java 层抛错，不是容器杀**。容器杀是无声的 137，连 `OutOfMemoryError` 都来不及抛。
- Netty 的引用计数（`ByteBuf.retain/release`）漏 release 就是堆外泄漏，堆上看不到。

**证据链**（JDK 8）：

- `java.lang.management.BufferPoolMXBean`（`direct`、`mapped`）看 Direct/Mapped 用量。
- **NMT**：启动参数 `-XX:NativeMemoryTracking=summary`，然后 `jcmd <pid> VM.native_memory summary`，把 Internal/Thread/Code/GC/DirectByteBuffers 各段拆开看；baseline 对比用 `VM.native_memory baseline` + `summary.diff`。
- `/proc/<pid>/smaps` 或 `pmap -x` 看 RSS 构成；容器侧看 `memory.usage_in_bytes` 和 `memory.stat` 的 `anon` / `file` 拆分——file 大头是页缓存，anon 大头才是真"吃"的内存。

**规划口径**：容器限额 ≥ `-Xmx` + `MaxDirectMemorySize` + 线程栈（`-Xss` × 线程数）+ 元空间（`-XX:MaxMetaspaceSize`，默认无界，要限）+ GC/代码缓存预留（几百 MB）。JDK 8 不懂容器限额（`UseCGroupMemoryLimitForHeap` 是 backport 实验项，JDK 8u191+ 才有），最稳的办法就是**所有上限都显式写死，让各项加起来低于 cgroup 限额**。

**上线前 JVM/诊断配置清单（JDK 8）**：

```bash
-Xms2g -Xmx2g                              # 堆，容器场景建议 Xms=Xmx
-XX:MaxMetaspaceSize=256m                  # 元空间必须设上限
-XX:MaxDirectMemorySize=512m               # 直接内存上限，必须显式
-Xss256k                                   # 线程栈
-XX:+HeapDumpOnOutOfMemoryError
-XX:HeapDumpPath=/data/dumps/
-XX:ErrorFile=/data/logs/hs_err_pid%p.log  # crash 日志落盘
-verbose:gc -XX:+PrintGCDetails -XX:+PrintGCDateStamps
-XX:+PrintGCApplicationStoppedTime         # 所有 STW，不只 GC
-Xloggc:/data/logs/gc-%t.log
-XX:+UseGCLogFileRotation -XX:NumberOfGCLogFiles=10 -XX:GCLogFileSize=50m
-XX:NativeMemoryTracking=summary           # NMT，留约 5-10% 开销换诊断能力
```

---

## 七、汇总：症状 → 先查什么 → 证据 → 可下结论的条件

| 症状 | 先查 | 关键证据 | 可下结论的条件 |
| :--- | :--- | :--- | :--- |
| Redis GET 慢、slowlog 空 | 排队 + fork/AOF | `INFO persistence` 的 `latest_fork_usec`、`rdb_bgsave_in_progress`、主线程慢操作 | fork 区间覆盖请求区间、覆盖长度同量级、无 BGSAVE 时正常 |
| `CompletableFuture.get` 超时、cancel 后接口仍慢 | 专用线程池 | pool active/queue/reject、下游 RT、池内任务栈 | 超时点之后 supplier 仍在池里跑；队列长度随下游 RT 上升 |
| 偶发慢、疑 GC | GC 日志 + 请求区间对齐 | `stopped: X` 记录、暂停频率、老年代水位、分配速率 | STW 区间覆盖慢请求且量级够；命中频率和慢请求频率匹配 |
| 多线程 BLOCKED | `jstack` 连续抓 2~3 把 | 同一监视器地址、持锁线程栈顶、锁内执行内容 | 等锁区间占请求耗时大头；或 `Found one Java-level deadlock` |
| 容器 137、堆不涨 | NMT + cgroup 口径 | `VM.native_memory summary`、`BufferPoolMXBean`、`memory.stat` 的 anon/file | anon 逼近限额、Direct/Internal 段持续增长；JVM 侧无 OOM 记录 |

**落地检查清单**（拿一次真实的慢告警跑一遍）：

- [ ] 拿到慢请求的精确 `t0 / t1`，算出 `D`；时钟源统一。
- [ ] 把请求拆成 排队 / 执行 / 下游 / 锁 几段，每段落时间轴。
- [ ] 候选事件全部换算成同一坐标系下的区间，算重叠 `d`；`d << D` 的直接排除。
- [ ] 每个候选都要有"平时基线"，没基线的异常值不作数。
- [ ] 至少一个伴随信号：积压/错误率/形态变化。
- [ ] 慢日志只代表执行段，排队时间去队列指标和时钟差里找。
- [ ] 结论写清楚"哪个区间解释了多少毫秒"，剩下的空白明写"未解释"。
- [ ] 上线参数：堆、元空间、直接内存上限全部显式写死并加总 ≤ 容器限额；GC 日志、HeapDumpOnOutOfMemoryError、NMT 开齐。

---

慢请求排查的真相往往不是"找到了凶手"，而是"排除了所有不可能"。时间轴对齐做的事，就是把"感觉像"变成"最多解释 62ms"，把"可能是 GC"变成"GC 解释了 62ms，剩下 18ms 还没主"。先拆 80ms，再谈定因。
