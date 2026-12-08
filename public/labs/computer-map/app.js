"use strict";

(() => {
  const { layers, nodes, comparisons } = EXECUTION_MAP;
  const { STAGES, PHASE, REDO, OUTCOME, snapshotAt } = MYSQL_LAB;
  const state = { selectedNode: "buffer-pool", isLab: false, hasLabNote: false, stage: 0, phase: PHASE.RUNNING };
  const byId = id => document.getElementById(id);
  const ui = {
    workspace: document.querySelector(".workspace"), overview: byId("overview-button"), lab: byId("lab-button"),
    map: byId("map-layers"), legend: byId("map-legend"), mapFoot: byId("map-foot"), labConcept: byId("lab-concept"),
    concept: byId("concept-content"), conceptPanel: byId("concept-panel"), labPanel: byId("lab-panel"), labHeading: byId("lab-heading"),
    start: byId("start-button"), reset: byId("reset-button"), timeline: byId("timeline"),
    stepLabel: byId("step-label"), stepTitle: byId("step-title"), stepDescription: byId("step-description"),
    stateList: byId("state-list"), recovery: byId("recovery"), previous: byId("prev-button"), next: byId("next-button"),
    bridgeMemory: byId("bridge-memory"), bridgeDisk: byId("bridge-disk"),
    crash: byId("crash-button"), recover: byId("recover-button"), resume: byId("resume-button"),
  };
  const mapButtons = new Map();
  const stepButtons = [];

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text, handler) {
    const control = element("button", className, text);
    control.type = "button";
    control.addEventListener("click", handler);
    return control;
  }

  function buildMap() {
    for (const layer of layers) {
      const section = element("section", "layer");
      section.dataset.layer = layer.id;
      const heading = element("h3", "layer-title");
      heading.append(element("span", "layer-number", layer.number), document.createTextNode(layer.title),
        element("span", "layer-subtitle", layer.subtitle));
      const groups = element("div", layer.groups.length > 1 ? "layer-groups has-groups" : "layer-groups");
      groups.append(...layer.groups.map(buildGroup));
      section.append(heading, groups);
      ui.map.append(section);
    }
  }

  function buildGroup(group) {
    const host = element("div", "layer-group");
    if (group.title) host.append(element("p", "group-title", group.title));
    const grid = element("div", group.nodes.length === 2 ? "node-grid is-pair" : "node-grid");
    for (const id of group.nodes) {
      const { title, hint } = nodes[id];
      const node = button("node", undefined, event => selectNode(id, event.detail !== 0));
      node.append(element("strong", "", title), element("span", "", hint));
      mapButtons.set(id, node);
      grid.append(node);
    }
    host.append(grid);
    return host;
  }

  function selectNode(id, fromPointer, fromSidebar = false) {
    state.selectedNode = id;
    if (state.isLab) {
      state.hasLabNote = true;
      renderLabNote();
    } else {
      renderConcept();
    }
    renderMap();
    if (fromSidebar) ui.concept.querySelector("h2").focus();
    if (fromPointer && matchMedia("(max-width: 790px)").matches) {
      (state.isLab ? ui.labConcept : ui.conceptPanel).scrollIntoView({ block: "nearest" });
    }
  }

  function renderMap() {
    const active = state.isLab ? snapshotAt(state.stage, state.phase).active : [];
    const hasSelection = !state.isLab || state.hasLabNote;
    for (const [id, control] of mapButtons) {
      control.setAttribute("aria-pressed", hasSelection && id === state.selectedNode);
      control.classList.toggle("is-related", !state.isLab && nodes[state.selectedNode].related.includes(id));
      control.classList.toggle("is-active", active.includes(id));
    }
    ui.legend.textContent = state.isLab ? "高亮：本步相关节点" : "虚线：与所选节点相关";
    ui.mapFoot.classList.toggle("is-route", state.isLab);
    if (state.isLab) {
      ui.mapFoot.replaceChildren(element("span", "", "本步路径"), document.createTextNode(getRoute()));
    } else {
      const arrow = element("span", "", "↳");
      arrow.setAttribute("aria-hidden", "true");
      ui.mapFoot.replaceChildren(arrow, document.createTextNode("同样叫「页」或「缓存」，先问："),
        element("strong", "", "谁管理？里面放什么？"));
    }
  }

  function getRoute() {
    if (state.phase === PHASE.OFF) return "内存状态清空，只保留已经持久化的内容。";
    if (state.phase === PHASE.RECOVERED) {
      const { outcome } = snapshotAt(state.stage, state.phase);
      return outcome === OUTCOME.REPLAYED ? "持久化 redo → 重放到内存中的 P42" : "从既有的数据文件读出 P42。";
    }
    return STAGES[state.stage].route;
  }

  function renderConcept() {
    const node = nodes[state.selectedNode];
    const title = element("h2", "concept-title", node.title);
    title.tabIndex = -1;
    const example = element("p", "example");
    example.append(element("strong", "", "举个例子："), document.createTextNode(node.example));
    const related = element("div", "related");
    const chips = element("div", "chips");
    for (const id of node.related) {
      chips.append(button("chip", nodes[id].title, event => selectNode(id, event.detail !== 0, true)));
    }
    related.append(element("p", "", "相关节点"), chips);
    ui.concept.replaceChildren(element("p", "kicker", `管理者 / ${node.owner}`), title,
      element("p", "concept-description", node.detail), example, related);
    for (const id of node.comparisons ?? []) {
      const pair = comparisons.find(({ nodes: ids }) => ids.includes(id) && ids.includes(state.selectedNode));
      if (pair) ui.concept.append(buildComparison(pair));
    }
  }

  function buildComparison(pair) {
    const block = element("details", "comparison");
    const row = element("div", "comparison-values");
    row.append(...pair.values.map(text => element("p", "", text)));
    block.append(element("summary", "", pair.label), row, element("p", "", pair.summary));
    return block;
  }

  function renderLabNote() {
    ui.labConcept.hidden = !state.hasLabNote || !state.isLab;
    if (ui.labConcept.hidden) return;
    const node = nodes[state.selectedNode];
    ui.labConcept.replaceChildren(element("h3", "", `${node.title} · ${node.owner}`), element("p", "", node.detail));
  }

  function showView(isLab, moveFocus = false) {
    state.isLab = isLab;
    ui.overview.setAttribute("aria-pressed", !isLab);
    ui.lab.setAttribute("aria-pressed", isLab);
    ui.labPanel.hidden = !isLab;
    ui.conceptPanel.hidden = isLab;
    ui.workspace.classList.toggle("is-lab", isLab);
    if (isLab) renderLab();
    else renderConcept();
    renderLabNote();
    renderMap();
    if (moveFocus) ui.labHeading.focus();
  }

  function buildTimeline() {
    STAGES.forEach(({ label }, index) => {
      const item = element("li");
      const control = button("", `${index + 1}. ${label}`, () => goToStage(index));
      item.append(control);
      ui.timeline.append(item);
      stepButtons.push(control);
    });
  }

  function goToStage(index) {
    if (state.phase !== PHASE.RUNNING || !STAGES[index]) return;
    state.stage = index;
    renderLab();
    renderMap();
  }

  function setPhase(phase, focusTarget) {
    state.phase = phase;
    renderLab();
    renderMap();
    focusTarget.focus();
  }

  function addStateRow(label, value, tone) {
    const row = element("div", "state-row");
    const cell = element("dd", "", value);
    if (tone) cell.dataset.tone = tone;
    row.append(element("dt", "", label), cell);
    ui.stateList.append(row);
  }

  function renderState(snapshot) {
    const memory = snapshot.bufferPage === null ? "无副本" : `余额 ${snapshot.bufferPage} · ${snapshot.isDirty ? "脏页" : "干净页"}`;
    const redoLabel = { [REDO.NONE]: "无本次修改的 redo", [REDO.VOLATILE]: "仅在内存", [REDO.DURABLE]: "已持久化" };
    const disk = `余额 ${snapshot.dataPage}`;
    ui.bridgeMemory.textContent = memory;
    ui.bridgeDisk.textContent = disk;
    ui.stateList.replaceChildren();
    addStateRow("Buffer Pool 中的 P42（InnoDB）", memory, snapshot.isDirty ? "volatile" : undefined);
    addStateRow("数据文件中的 P42（InnoDB）", disk, "durable");
    addStateRow("本次修改的 redo", redoLabel[snapshot.redo], snapshot.redo);
    addStateRow(state.phase === PHASE.RUNNING ? "当前提交状态" : "断电前的提交状态",
      snapshot.isCommitAcknowledged ? "提交已返回成功" : "未返回提交成功");
  }

  function renderStep(snapshot) {
    const stepNumber = String(state.stage + 1).padStart(2, "0");
    const stepCount = String(STAGES.length).padStart(2, "0");
    ui.stepLabel.textContent = `STEP ${stepNumber} / ${stepCount}`;
    ui.recovery.hidden = state.phase !== PHASE.RECOVERED;
    if (state.phase === PHASE.RUNNING) {
      ui.stepTitle.textContent = snapshot.title;
      ui.stepDescription.textContent = snapshot.description;
    } else if (state.phase === PHASE.OFF) {
      ui.stepTitle.textContent = "断电：内存已清空";
      ui.stepDescription.textContent = "Buffer Pool 和未持久化的 redo 不再存在。先观察下方剩下哪些状态，再重启。";
    } else {
      const reasons = {
        [OUTCOME.UNCHANGED]: "本次修改没有留下持久化的 redo，数据文件里还是旧值。",
        [OUTCOME.REPLAYED]: "数据文件还是旧值，但恢复重放了持久化的 redo，先把内存里的 P42 恢复成新值。",
        [OUTCOME.ON_DISK]: "这次修改已经写入数据文件，恢复不需要把这次修改重复应用到 P42。",
      };
      ui.stepTitle.textContent = "重启后，读取这条记录";
      ui.stepDescription.textContent = reasons[snapshot.outcome];
      ui.recovery.replaceChildren(element("strong", "", `SELECT 读到：余额 ${snapshot.balance}`));
    }
  }

  function renderLab() {
    const isRunning = state.phase === PHASE.RUNNING;
    const snapshot = snapshotAt(state.stage, state.phase);
    renderStep(snapshot);
    renderState(snapshot);
    stepButtons.forEach((control, index) => {
      if (index === state.stage) control.setAttribute("aria-current", "step");
      else control.removeAttribute("aria-current");
      control.disabled = !isRunning;
    });
    ui.previous.disabled = state.stage === 0;
    ui.next.disabled = state.stage === STAGES.length - 1;
    for (const control of [ui.previous, ui.next, ui.crash]) control.hidden = !isRunning;
    ui.recover.hidden = state.phase !== PHASE.OFF;
    ui.resume.hidden = isRunning;
  }

  function bindActions() {
    ui.overview.addEventListener("click", () => showView(false));
    ui.lab.addEventListener("click", () => showView(true));
    ui.start.addEventListener("click", () => showView(true, true));
    ui.reset.addEventListener("click", () => {
      state.stage = 0;
      state.hasLabNote = false;
      renderLabNote();
      setPhase(PHASE.RUNNING, ui.reset);
    });
    ui.previous.addEventListener("click", () => {
      goToStage(state.stage - 1);
      if (ui.previous.disabled) ui.next.focus();
    });
    ui.next.addEventListener("click", () => {
      goToStage(state.stage + 1);
      if (ui.next.disabled) ui.crash.focus();
    });
    ui.crash.addEventListener("click", () => setPhase(PHASE.OFF, ui.recover));
    ui.recover.addEventListener("click", () => setPhase(PHASE.RECOVERED, ui.resume));
    ui.resume.addEventListener("click", () => setPhase(PHASE.RUNNING, ui.crash));
  }

  buildMap();
  buildTimeline();
  bindActions();
  showView(false);
})();
