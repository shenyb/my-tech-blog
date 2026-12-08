"use strict";

const MYSQL_LAB = (() => {
  const OLD_BALANCE = 100;
  const NEW_BALANCE = 120;
  const PHASE = Object.freeze({ RUNNING: "running", OFF: "off", RECOVERED: "recovered" });
  const REDO = Object.freeze({ NONE: "none", VOLATILE: "volatile", DURABLE: "durable" });
  const OUTCOME = Object.freeze({ UNCHANGED: "unchanged", REPLAYED: "replayed", ON_DISK: "on-disk" });
  const STAGES = [
    { label: "准备", title: "磁盘上先有一份旧数据", description: "P42 是数据文件里的一个 InnoDB 数据页，记录 id=7 的余额是 100。实验从这张页还没进入 Buffer Pool 开始。", route: "尚未发起读写，数据页 P42 位于数据文件中。", active: ["mysql-page", "ssd"], bufferPage: null, isDirty: false, dataPage: OLD_BALANCE, redo: REDO.NONE, isCommitAcknowledged: false },
    { label: "读页", title: "把 P42 读进 Buffer Pool", description: "这次 Buffer Pool 未命中，从数据文件读取 P42。内存副本和数据文件中的余额都是 100，尚未发生修改。", route: "数据文件 → 文件 I/O → Buffer Pool 中的 P42", active: ["ssd", "file-io", "buffer-pool", "mysql-page", "ram"], bufferPage: OLD_BALANCE, isDirty: false, dataPage: OLD_BALANCE, redo: REDO.NONE, isCommitAcknowledged: false },
    { label: "改页", title: "内存页变脏，同时生成 redo", description: "事务把 Buffer Pool 中 P42 的余额改成 120，并生成 redo。在本次演示选择的时序里，这条 redo 此时还只在内存，磁盘数据页仍是 100。", route: "修改内存里的 P42，另把重做信息写入内存日志缓冲区。", active: ["buffer-pool", "mysql-page", "redo-log", "ram"], bufferPage: NEW_BALANCE, isDirty: true, dataPage: OLD_BALANCE, redo: REDO.VOLATILE, isCommitAcknowledged: false },
    { label: "提交", title: "提交成功：持久化的是 redo", description: "在当前配置下，提交返回成功时已有持久化的 redo。P42 仍是脏页，数据文件仍是旧值。现在断电，看看重启会读到什么。", route: "Redo 日志缓冲区 → 文件 I/O → 持久化 redo；数据页未刷。", active: ["redo-log", "file-io", "ssd"], bufferPage: NEW_BALANCE, isDirty: true, dataPage: OLD_BALANCE, redo: REDO.DURABLE, isCommitAcknowledged: true },
    { label: "刷页", title: "后台把脏页写回数据文件", description: "这次后台刷写完成后，数据文件中的 P42 也是 120。这里演示的是数据页在提交之后刷写的一种时序，不是所有数据页都必须等提交才刷。", route: "Buffer Pool 的脏页 P42 → 文件 I/O → 持久化的数据文件", active: ["mysql-page", "buffer-pool", "file-io", "ssd"], bufferPage: NEW_BALANCE, isDirty: false, dataPage: NEW_BALANCE, redo: REDO.DURABLE, isCommitAcknowledged: true },
  ];

  function snapshotAt(index, phase = PHASE.RUNNING) {
    if (!Number.isInteger(index) || !STAGES[index]) throw new RangeError("无效的实验步骤");
    const stage = STAGES[index];
    if (phase === PHASE.RUNNING) return { ...stage };
    if (phase !== PHASE.OFF && phase !== PHASE.RECOVERED) throw new RangeError("无效的模拟状态");

    const durableState = {
      dataPage: stage.dataPage,
      redo: stage.redo === REDO.DURABLE ? REDO.DURABLE : REDO.NONE,
      isCommitAcknowledged: stage.isCommitAcknowledged,
    };
    if (phase === PHASE.OFF) return { ...durableState, bufferPage: null, isDirty: false, active: ["ssd"] };
    return recover(durableState);
  }

  function recover(durableState) {
    const isReplayNeeded = durableState.redo === REDO.DURABLE && durableState.dataPage !== NEW_BALANCE;
    if (isReplayNeeded) {
      return { ...durableState, bufferPage: NEW_BALANCE, isDirty: true, balance: NEW_BALANCE,
        outcome: OUTCOME.REPLAYED, active: ["ssd", "file-io", "redo-log", "mysql-page", "buffer-pool", "ram"] };
    }
    return { ...durableState, bufferPage: durableState.dataPage, isDirty: false, balance: durableState.dataPage,
      outcome: durableState.dataPage === NEW_BALANCE ? OUTCOME.ON_DISK : OUTCOME.UNCHANGED,
      active: ["ssd", "file-io", "buffer-pool", "mysql-page", "ram"] };
  }

  return { STAGES, PHASE, REDO, OUTCOME, snapshotAt };
})();

if (typeof module !== "undefined") module.exports = MYSQL_LAB;
