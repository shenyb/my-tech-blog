"use strict";

const EXECUTION_MAP = {
  layers: [
    { id: "application", number: "01", title: "应用与数据库", subtitle: "APPLICATION", groups: [
      { title: "MySQL · InnoDB", nodes: ["mysql-page", "buffer-pool", "redo-log"] },
      { title: "Redis", nodes: ["redis-memory", "aof"] },
    ] },
    { id: "os", number: "02", title: "操作系统", subtitle: "OPERATING SYSTEM", groups: [
      { nodes: ["virtual-page", "page-cache", "file-io"] },
    ] },
    { id: "hardware", number: "03", title: "硬件", subtitle: "HARDWARE", groups: [
      { nodes: ["cpu-cache", "ram", "ssd"] },
    ] },
  ],
  nodes: {
    "mysql-page": {
      title: "InnoDB 数据页", hint: "数据库的数据单位", owner: "MySQL · InnoDB", detail: "InnoDB 按页组织表和索引，新页由 InnoDB 按需分配和格式化。读取已有页时，InnoDB 把数据文件中的页读入 Buffer Pool，而不是重新初始化页的内容。",
      example: "数据文件中的 P42 和 Buffer Pool 中的 P42 是同一个数据库页的两处内容。更新先改内存副本，在写回之前它就是脏页。",
      related: ["buffer-pool", "virtual-page", "ssd"], comparisons: ["virtual-page"],
    },
    "buffer-pool": {
      title: "Buffer Pool", hint: "InnoDB 自己的页缓存", owner: "MySQL · InnoDB", detail: "InnoDB 在进程内存中管理的一块区域，用来缓存表和索引的数据页。读操作命中时不必再读数据文件；更新先改内存中的页，脏页随后由 InnoDB 调度写回。",
      example: "更新余额后，Buffer Pool 里的 P42 可以是 120，数据文件里的 P42 仍然是 100。",
      related: ["mysql-page", "page-cache", "ram"], comparisons: ["page-cache"],
    },
    "redo-log": {
      title: "Redo Log", hint: "恢复用的重做日志", owner: "MySQL · InnoDB", detail: "记录页修改所需的重做信息。日志先在内存中生成；在相应 redo 持久化之前，InnoDB 不会先持久化对应的数据页修改，这就是预写日志（WAL）的要点。",
      example: "实验中提交后即使磁盘上的 P42 还是旧的，崩溃恢复也能重放已经持久化的 redo，把已提交的修改找回来。",
      related: ["mysql-page", "file-io", "ssd"],
    },
    "redis-memory": {
      title: "Redis 内存数据", hint: "运行中的键和值", owner: "Redis", detail: "Redis 正常运行时在进程内存中操作键值数据。命令执行成功和写入已经持久化是两个判断；断电后的恢复取决于启用的持久化机制和配置。",
      example: "执行 SET k 120 后，GET k 可以立即读到 120；这本身不说明磁盘已经有这次写入。",
      related: ["aof", "ram"],
    },
    aof: {
      title: "AOF", hint: "追加持久化日志", owner: "Redis", detail: "开启 AOF 后，Redis 把修改数据的操作追加到日志，供重启时重建数据。写入文件与同步到持久存储不是一回事；同步时机由 appendfsync 等配置决定。",
      example: "用 everysec 策略时，不必每次写命令都等一次同步；异常停机可能丢失还没同步的最近写入。",
      related: ["redis-memory", "file-io", "ssd"],
    },
    "virtual-page": {
      title: "虚拟内存页", hint: "进程地址空间的分块", owner: "操作系统与硬件", detail: "进程的虚拟地址空间按页划分。操作系统维护页表，把已驻留的虚拟页映射到 RAM 的物理页框，CPU 访问时按这个映射找到数据。",
      example: "Buffer Pool 中 P42 的字节占用一段虚拟地址。InnoDB 知道这些字节是记录和索引，操作系统只负责这些地址的映射，不理解里面存了什么。",
      related: ["mysql-page", "ram"], comparisons: ["mysql-page"],
    },
    "page-cache": {
      title: "文件页缓存", hint: "内核缓存文件内容", owner: "操作系统内核", detail: "使用缓冲文件 I/O 时，操作系统通常把文件内容缓存在内存里。它按文件及偏移管理内容，并不理解 InnoDB 页中的行或索引。",
      example: "Linux 的直接 I/O 可让特定文件读写绕过文件页缓存。是否经过它，得看文件和 I/O 方式，不是看架构图上谁在上一层。",
      related: ["buffer-pool", "file-io", "ram"], comparisons: ["buffer-pool"],
    },
    "file-io": {
      title: "文件 I/O", hint: "读写、同步与持久化", owner: "应用与操作系统的接口", detail: "应用通过文件 I/O 读写数据。缓冲写的 write 返回不保证持久化；需要持久化时会使用 fsync 等同步机制，并依赖存储系统正确兑现其保证。",
      example: "先问“写的是数据文件还是日志文件”，再问“只是写入了，还是已经同步到持久存储”。",
      related: ["page-cache", "redo-log", "aof", "ssd"],
    },
    "cpu-cache": {
      title: "CPU Cache", hint: "核心附近的高速缓存", owner: "CPU 硬件", detail: "CPU 访问内存时，硬件会按缓存行缓存数据，以减少访问 RAM 的延迟。缓存行不是操作系统内存页，也不是数据库页。",
      example: "InnoDB 的 Buffer Pool 命中，表示找到库自己缓存的数据页；不表示这一页现在就在 CPU Cache 中。",
      related: ["ram"],
    },
    ram: {
      title: "RAM", hint: "易失性主存", owner: "内存硬件", detail: "RAM 承载进程和内核正在使用的数据。本图里的 Redis 活数据、Buffer Pool 里的页、内核文件页缓存都可以驻留在 RAM，但由不同层管理。",
      example: "本实验模拟断电，而不只是杀掉 MySQL 进程：断电后，未持久化的内存状态不保留。",
      related: ["cpu-cache", "virtual-page", "page-cache", "buffer-pool", "redis-memory"],
    },
    ssd: {
      title: "SSD", hint: "持久存储", owner: "存储硬件", detail: "用于在断电后保留数据。应用发起写入和数据实际持久化是两件事；本图只把系统确认持久化的内容算进断电后仍存在的状态。",
      example: "更新后的 redo 和旧的数据页可以同时存在于持久存储上，因为它们属于不同的文件。",
      related: ["file-io", "redo-log", "mysql-page", "aof"],
    },
  },
  comparisons: [
    { nodes: ["mysql-page", "virtual-page"], label: "数据库页和虚拟内存页有什么区别？", summary: "两者不要求同大小或一一对应。数据库用页组织记录，操作系统用页管理内存映射。", values: ["InnoDB：组织表和索引，决定数据库读写的页边界。", "操作系统：划分虚拟地址空间，管理对物理页框的映射。"] },
    { nodes: ["buffer-pool", "page-cache"], label: "Buffer Pool 和文件页缓存有什么区别？", summary: "都可以占用 RAM，但管理者不同。访问能否同时经过这两层，取决于 I/O 方式。", values: ["InnoDB：以数据库的页为单位，知道哪一页已被修改。", "操作系统：以文件及偏移为依据，不理解数据库里的表和记录。"] },
  ],
};
