"use strict";

const Tracker = window.Tracker;
const STORAGE_KEY = "jinghe-assistant-v" + Tracker.SYNC_SCHEMA;
const PREVIOUS_STORAGE_KEY = "jinghe-assistant-v3";
const LEGACY_STORAGE_KEY = "jinghe-assistant-v1";
const UI_KEY = "jinghe-assistant-ui-v1";
const FONT_KEY = "jinghe-assistant-font-v1";
const FONT_PRESETS = new Set(["system", "rounded", "clear", "journal"]);
const RAID_LIMIT_LABELS = {
  "character-raid": "角色单本",
  "character-total": "角色总奖励",
  "account-raid": "账号单本",
  "account-total": "账号总奖励",
};
const clearTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const byId = (id) => document.getElementById(id);
const market = window.JingheMarket?.mount();
const toolNav = byId("tool-nav");
const toolButtons = toolNav.querySelectorAll("button[data-tool]");
const accountList = byId("account-list");
const raidView = byId("raid-view");
const accountTabs = byId("account-tabs");
const roleTools = byId("role-tools");
let roleToolsRef = null;
let editingCounts = false;
const actionDialog = byId("action-dialog");
const backupDialog = byId("backup-dialog");
const batchDialog = byId("batch-dialog");
const jinquanClearDialog = byId("jinquan-clear-dialog");
const raidCatalogDialog = byId("raid-catalog-dialog");
const raidQuotaDialog = byId("raid-quota-dialog");
const raidClearsDialog = byId("raid-clears-dialog");
const restoreDialog = byId("raid-restore-dialog");
const recoveryDialog = byId("recovery-dialog");
const fontDialog = byId("font-settings-dialog");
const fontChoices = fontDialog.querySelectorAll('input[name="font-preset"]');
const fontNote = byId("font-settings-note");
const defaultFontNote = fontNote.textContent;
const searchInput = byId("role-search");
const searchClear = byId("clear-role-search");
const searchResults = byId("search-results");
const searches = new Map();
let composingSearch = false;
const backupInput = byId("backup-input");

let storageNotice = "保存在此浏览器";
let needsMigration = false;
let storageReadError = false;
let deviceSync = null;
let state = readState(true);
const preferences = readPreferences();
let pendingAction = null;
let pendingUidCheck = null;
let toastTimer = null;
let pendingUndo = null;
let batchContext = null;
let quotaContext = null;
let raidClearsContext = null;
let restoreServerId = null;
let recoveryWriting = false;

state.activeServer = "regular";

function readState(allowLegacy = false) {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    // Keep old tabs from rewriting this tab’s data through storage events.
    const legacy = saved === null && allowLegacy
      ? localStorage.getItem(PREVIOUS_STORAGE_KEY) ?? localStorage.getItem("jinghe-assistant-v2") ?? localStorage.getItem(LEGACY_STORAGE_KEY)
      : null;
    const records = saved ?? legacy;
    const parsed = records === null ? Tracker.createAppState() : Tracker.normalizeAppState(JSON.parse(records));
    needsMigration = legacy !== null;
    storageReadError = false;
    return parsed;
  } catch (error) {
    storageReadError = true;
    storageNotice = "无法读取浏览器存储";
    console.error("无法读取晶核助手的记录", error);
    return Tracker.createAppState();
  }
}

function readPreferences() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(UI_KEY) || "null");
  } catch {
    stored = null;
  }
  return Object.fromEntries(["regular", "season"].map((server) => {
    const saved = stored?.[server];
    const filters = saved?.filters;
    const tool = saved?.tool === "stamina" ? "stamina" : saved?.tool === "tasks" ? "tasks" : "raids";
    const sort = ["power", "resistance", "level", "pending"].includes(saved?.sort) ? saved.sort : "default";
    return [server, {
      tool,
      sort,
      raidView: saved?.raidView === "cards" ? "cards" : "table",
      account: typeof saved?.account === "string" ? saved.account : "",
      compact: saved?.compact === true,
      showArchived: saved?.showArchived === true,
      filters: {
        raids: filters?.raids === "raid" ? "raid" : "all",
        stamina: filters?.stamina === "stamina" ? "stamina" : "all",
      },
      collapsed: Array.isArray(saved?.collapsed)
        ? saved.collapsed.filter((id) => typeof id === "string")
        : [],
    }];
  }));
}

function savePreferences() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(preferences));
  } catch {
    // Preferences still apply while this page is open.
  }
}

function applyFontPreset(value) {
  const preset = FONT_PRESETS.has(value) ? value : "system";
  document.documentElement.dataset.fontPreset = preset;
  for (const choice of fontChoices) choice.checked = choice.value === preset;
}

function restoreFontPreset() {
  let saved;
  try {
    saved = localStorage.getItem(FONT_KEY);
  } catch {
    fontNote.textContent = "字体可在当前页面切换。";
  }
  applyFontPreset(saved);
}

function currentFilter() {
  return preferences[state.activeServer].filters[currentTool()];
}

function changeFilter(filter) {
  preferences[state.activeServer].filters[currentTool()] = filter;
  savePreferences();
}

function setCollapsed(accountId, collapsed) {
  const prefs = preferences[state.activeServer];
  prefs.collapsed = prefs.collapsed.filter((id) => id !== accountId);
  if (collapsed) prefs.collapsed.push(accountId);
  savePreferences();
}

function renderStorageStatus() {
  const status = byId("storage-status");
  status.textContent = storageNotice;
  status.dataset.state = /无法|未保存/.test(storageNotice) ? "error" : "ready";
}

function saveState(notifySync = true) {
  try {
    if (storageReadError) return false;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    needsMigration = false;
    storageNotice = "已保存到此浏览器";
    renderStorageStatus();
    if (notifySync) deviceSync?.localChanged();
    return true;
  } catch (error) {
    storageNotice = "未保存 · 请导出备份";
    renderStorageStatus();
    console.error("无法保存晶核助手的记录", error);
    return false;
  }
}

function changedServers(before, after) {
  return ["regular", "season"].filter((id) => JSON.stringify(before.servers[id]) !== JSON.stringify(after.servers[id]));
}

function scopedSnapshot(snapshot, ids) {
  return {
    dailyDate: snapshot.dailyDate,
    dailyResetHour: snapshot.dailyResetHour,
    servers: Object.fromEntries(ids.map((id) => [id, snapshot.servers[id]])),
  };
}

async function saveRestorable(label, nextState, replaceUnreadable = false) {
  if (recoveryWriting) throw new Error("有一项批量操作正在保存，请稍后再试。");
  recoveryWriting = true;
  const previous = state;
  const readError = storageReadError;
  let pointId;
  try {
    const before = Tracker.snapshotApp(previous);
    const after = Tracker.snapshotApp(nextState);
    const ids = changedServers(before, after);
    if (ids.length) {
      try {
        pointId = await window.JingheRecovery.add({
          label,
          createdAt: Date.now(),
          before: scopedSnapshot(before, ids),
          after: scopedSnapshot(after, ids),
        });
      } catch {
        throw new Error("无法保存恢复点，请检查浏览器存储后重试。");
      }
    }
    if (state !== previous || changedServers(before, Tracker.snapshotApp(state)).length) {
      throw new Error("记录刚刚更新，请重新预览后保存。");
    }
    state = nextState;
    if (replaceUnreadable) storageReadError = false;
    if (saveState()) {
      if (pointId) void window.JingheRecovery.trim().catch(() => {});
      return true;
    }
    state = previous;
    storageReadError = readError;
    if (pointId) await window.JingheRecovery.remove(pointId).catch(() => {});
    return false;
  } catch (error) {
    if (pointId) await window.JingheRecovery.remove(pointId).catch(() => {});
    throw error;
  } finally {
    recoveryWriting = false;
  }
}

function resetAtBoundary(notifySync = true) {
  const now = new Date();
  if (state.dailyDate === Tracker.dailyCycleKey(now) && state.dailyResetHour === Tracker.DAILY_RESET_HOUR) {
    return false;
  }
  const result = Tracker.ensureDailyReset(state, now);
  state = result.state;
  saveState(notifySync);
  return result.reset;
}

function updateDay() {
  if (resetAtBoundary()) {
    render();
    showToast("今日进度已重置");
  }
}

function editRecord(edit, message) {
  resetAtBoundary();
  edit();
  const saved = saveState();
  render();
  if (message) showToast(saved ? message : message + "，请导出备份");
}

function currentTool() {
  return preferences[state.activeServer].tool;
}

function changeTool(tool) {
  editingCounts = false;
  preferences[state.activeServer].tool = tool;
  savePreferences();
}

function currentServer() {
  return state.servers[state.activeServer];
}

function searchKey(value) {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

function currentSearch() {
  return searchKey(searches.get(state.activeServer) || "");
}

function updateSearch() {
  const previous = searches.get(state.activeServer) || "";
  if (searchInput.value === previous) return;
  searches.set(state.activeServer, searchInput.value);
  if (resetAtBoundary()) render();
  else renderAccounts();
}

searchInput.addEventListener("compositionstart", () => { composingSearch = true; });
searchInput.addEventListener("compositionend", () => {
  composingSearch = false;
  updateSearch();
});
searchInput.addEventListener("input", (event) => {
  if (!composingSearch && !event.isComposing) updateSearch();
});
searchClear.addEventListener("click", () => {
  searchInput.value = "";
  searchInput.focus({ preventScroll: true });
  updateSearch();
});


function toneIndex(value, modulo) {
  const text = String(value || "");
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % modulo;
}

function nameBadge(value, fallback) {
  const compactName = String(value || "").trim().replace(/[\s_-]+/g, "");
  if (!compactName) return fallback;
  const characters = Array.from(compactName);
  if (/^[a-z0-9]$/i.test(characters[0])) {
    return characters.slice(0, 2).join("").toUpperCase();
  }
  return characters[0];
}

function make(tag, className, ...children) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

function button(label, className, data = {}) {
  const control = make("button", className, label);
  control.type = "button";
  Object.assign(control.dataset, data);
  return control;
}

function showToast(message, undo) {
  const toast = byId("toast");
  const settings = byId("raid-settings");
  if (settings.open) settings.append(toast);
  const undoButton = byId("undo-record");
  clearTimeout(toastTimer);
  pendingUndo = undo || null;
  byId("toast-message").textContent = message;
  undoButton.hidden = !pendingUndo;
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
    pendingUndo = null;
  }, pendingUndo ? 12000 : 2700);
}

byId("undo-record").addEventListener("click", () => {
  const undo = pendingUndo;
  pendingUndo = null;
  if (undo) undo();
});

function recordCompletion(changes, message, options = {}) {
  if (!changes.length) return;
  const date = state.dailyDate;
  const saved = saveState();
  if (typeof options.afterSave === "function") options.afterSave();
  else render();
  showToast(saved ? message : message + "，请导出备份", () => {
    resetAtBoundary();
    if (state.dailyDate !== date) {
      render();
      showToast("已进入新的一天");
      return;
    }
    let restored = 0;
    for (const { ref, before, after, clearId } of changes.slice().reverse()) {
      const entry = records(ref);
      if (clearId) {
        if (Tracker.undoRaidClear(entry.server, entry.account, entry.character, entry.raid, clearId)) {
          restored += 1;
        }
        continue;
      }
      const target = entry.character;
      if (!target || !Object.entries(after).every(([field, value]) => target[field] === value)) continue;
      Object.assign(target, before);
      restored += 1;
    }
    if (restored) {
      const undoSaved = saveState();
      render();
      showToast(undoSaved ? "已撤销 " + restored + " 笔记录" : "已撤销，请导出备份");
    } else {
      showToast("这些记录已经更新");
    }
  });
}

function summaryText(summary) {
  if (!summary.accountCount) return "暂无账号";
  if (!summary.characterCount) return "暂无角色";
  if (!summary.staminaPending && !summary.raidsPending) return "今日已完成";
  return "体力待刷 " + summary.staminaPending + " · 副本待打 " + summary.raidsPending;
}

function renderOverview() {
  const regular = Tracker.summarize(state.servers.regular, { repeatable: true });
  const season = Tracker.summarize(state.servers.season, { repeatable: true });
  const selected = state.activeServer === "regular" ? regular : season;
  byId("regular-summary").textContent = summaryText(regular);
  byId("season-summary").textContent = summaryText(season);
  const archivedText = selected.archivedCount ? "（含 " + selected.archivedCount + " 已归档）" : "";
  byId("roster-meta").textContent = selected.accountCount + " 个账号 · " + selected.zoneCount + " 个区服 · " + selected.characterCount + " 个角色" + archivedText;
  byId("tool-raid-summary").textContent = "可打 " + selected.raidsPending + " 项 · 已打 " + selected.raidsDoneToday + " 次";
  byId("tool-stamina-summary").textContent = "待刷 " + selected.staminaPending + " · 已刷 " + selected.staminaDone;
  const tasksSummary = byId("tool-tasks-summary");
  if (tasksSummary) {
    tasksSummary.textContent = window.JingheFeatures?.tasksSummaryText(state.servers[state.activeServer]) || "暂无清单项";
  }
  window.JingheFeatures?.refreshOverview();
  renderAccountTabs();
  if (!byId("raid-settings").open) return;
  const overview = byId("raid-overview");
  overview.hidden = !selected.characterCount;
  overview.replaceChildren(...selected.raids.map((raid) => (
    make("div", "raid-summary",
      make("strong", "", raid.name),
      make("small", "", "剩余 " + raid.remaining + " 次 · 今日已打 " + raid.doneToday + " 次")
    )
  )));
}

function syncQuickNav() {
  let activeId = "quick-records";
  if (byId("stats-dialog")?.open) activeId = "quick-stats";
  else if (byId("market-dialog")?.open || byId("market-tools-dialog")?.open) activeId = "quick-market";
  else if (byId("raid-settings")?.open || raidCatalogDialog.open || restoreDialog.open) activeId = "quick-settings";
  for (const id of ["quick-records", "quick-stats", "quick-market", "quick-settings"]) {
    const control = byId(id);
    if (!control) continue;
    if (id === activeId) control.setAttribute("aria-current", "page");
    else control.removeAttribute("aria-current");
  }
}

function openRaidSettings() {
  closeMenus();
  if (resetAtBoundary()) render();
  byId("raid-settings").showModal();
  renderOverview();
  syncQuickNav();
}

byId("quick-records").addEventListener("click", () => {
  window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  syncQuickNav();
});
byId("quick-stats").addEventListener("click", () => {
  if (window.JingheFeatures?.openStatsDialog) window.JingheFeatures.openStatsDialog();
  else byId("open-stats")?.click();
});
byId("quick-market").addEventListener("click", () => {
  closeMenus();
  byId("market-dialog").showModal();
  syncQuickNav();
});
byId("close-market").addEventListener("click", () => { byId("market-dialog").close(); syncQuickNav(); });
byId("quick-settings").addEventListener("click", openRaidSettings);
byId("jump-to-settings")?.addEventListener("click", openRaidSettings);
byId("close-raid-settings").addEventListener("click", () => { byId("raid-settings").close(); syncQuickNav(); });
byId("raid-settings").addEventListener("close", () => {
  if (byId("raid-settings").contains(byId("toast"))) document.body.append(byId("toast"));
  syncQuickNav();
});
for (const dialogId of ["stats-dialog", "market-dialog", "market-tools-dialog", "raid-catalog-dialog", "raid-restore-dialog"]) {
  byId(dialogId)?.addEventListener("close", syncQuickNav);
}

function renderSettings() {
  const server = currentServer();
  const mode = Tracker.getRaidMode(server);
  const pair = mode === "pair";
  byId("raid-mode").value = mode;
  byId("raid-settings-note").textContent = pair
    ? "选择本期开放的两个轮换团本。"
    : "选择要记录的副本，至少保留一个。";
  byId("max-attempts").textContent = server.maxAttempts + " 次 · 修改";
  byId("table-limit").textContent = "默认 " + server.maxAttempts + " 次 ▾";
  byId("table-limit").setAttribute("aria-label", "修改本服默认上限，当前 " + server.maxAttempts + " 次");
  byId("restore-raids").disabled = !(server.serverId === "regular" ? server.accounts.length : characterTotal(server));

  const catalog = Tracker.getRaidCatalog(server);
  const controls = byId("raid-controls");
  if (pair) {
    controls.replaceChildren(make("div", "raid-selects", ...server.activeRaids.map((name, index) => {
      const select = make("select", "");
      select.dataset.slot = String(index);
      for (const raid of catalog) {
        const option = make("option", "", raid.name + (raid.detail ? " · " + raid.detail : ""));
        option.value = raid.name;
        select.append(option);
      }
      select.value = name;
      return make("label", "", make("span", "", "轮换位 " + (index + 1)), select);
    })));
  } else {
    controls.replaceChildren(make("div", "raid-pills", ...catalog.map((raid) => {
      const chip = button(raid.name, "raid-pill", { action: "toggle-catalog", raid: raid.name });
      chip.setAttribute("aria-pressed", String(server.activeRaids.includes(raid.name)));
      return chip;
    })));
  }
}

function tableView() {
  return currentTool() === "raids" && preferences[state.activeServer].raidView === "table";
}

function renderFilters() {
  const tool = currentTool();
  const bar = byId("filters");
  bar.hidden = !currentServer().accounts.length;
  raidView.hidden = bar.hidden || tool !== "raids";
  for (const control of raidView.children) {
    control.setAttribute("aria-pressed", String(control.dataset.view === preferences[state.activeServer].raidView));
  }
  if (bar.dataset.filterType !== tool) {
    const options = tool === "raids"
      ? [["all", "全部"], ["raid", "仅待打"]]
      : [["all", "全部"], ["stamina", "仅待刷"]];
    bar.replaceChildren(...options.map(([key, label]) => button(label, "filter-button", { filter: key })));
    bar.dataset.filterType = tool;
  }
  const selected = currentFilter();
  for (const control of bar.children) {
    control.setAttribute("aria-pressed", String(control.dataset.filter === selected));
  }
}

function entryData(account, zone, character) {
  const data = { account: account.id };
  if (zone) data.zone = zone.id;
  if (character) data.character = character.id;
  return data;
}

function entryName(account, zone, character) {
  if (character) return "角色「" + character.name + "」";
  if (zone) return "区服「" + zone.name + "」";
  return "账号「" + account.name + "」";
}

function entryButton(label, action, account, zone, character) {
  const control = button(label, "button button--quiet", { ...entryData(account, zone, character), action });
  control.setAttribute("aria-label", entryName(account, zone, character) + " " + label.replace(/^[＋+]\s*/, ""));
  return control;
}

function entryMenu(account, zone, character, ...actions) {
  const trigger = make("summary", "menu-trigger", "⋯");
  trigger.setAttribute("aria-label", entryName(account, zone, character) + " 更多操作");
  Object.assign(trigger.dataset, entryData(account, zone, character), { menu: "" });
  return make("details", "entry-menu", trigger, make("div", "entry-menu-items", ...actions));
}

function staminaButton(account, zone, character, compact = false) {
  const control = button("", compact ? "stamina-toggle table-check" : "stamina-toggle", {
    ...entryData(account, zone, character), action: "stamina",
  });
  if (!compact) {
    const check = make("span", "task-check", character.staminaDone ? "✓" : "");
    check.setAttribute("aria-hidden", "true");
    control.append(check);
  }
  control.append(make("span", compact ? "table-status" : "stamina-status-badge", character.staminaDone ? "已刷" : "待刷"));
  control.setAttribute("aria-pressed", String(character.staminaDone));
  control.setAttribute("aria-label", entryName(account, zone, character) + "体力已刷");
  if (compact) control.disabled = Tracker.isCharacterArchived(character);
  return control;
}

function characterCopyButton(field, value, label) {
  const control = button("", "character-copy");
  control.title = "复制" + field;
  control.setAttribute("aria-label", control.title + " " + value);
  const icon = make("span", "copy-icon");
  icon.setAttribute("aria-hidden", "true");
  const feedback = make("span", "copy-feedback");
  feedback.setAttribute("role", "status");
  control.append(label, icon, feedback);

  let timer;
  control.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      // 独立提示，避免替换通关后的“撤销”按钮。
      clearTimeout(timer);
      feedback.textContent = "已复制";
      timer = setTimeout(() => { feedback.textContent = ""; }, 1200);
    } catch {
      const dialog = byId("manual-copy");
      const input = byId("manual-copy-value");
      byId("manual-copy-title").textContent = control.title;
      input.value = value;
      if (!dialog.open) dialog.showModal();
      input.focus();
      input.select();
    }
  });
  return control;
}

function anthemBadge(kind, info) {
  const isGrand = kind === "grand";
  const prefix = isGrand ? "大赞歌" : "小赞歌";
  const stateClass = info.expired
    ? " character-badge--anthem-expired"
    : (isGrand ? " character-badge--anthem-grand" : " character-badge--anthem-small")
      + (info.expiringSoon ? " is-soon" : "");
  const label = info.expired ? prefix + "已过期" : prefix + " " + info.shortText;
  const badge = make("span", "character-badge" + stateClass, label);
  badge.title = prefix + (isGrand ? "（该区所有角色共享）" : "（仅当前角色）")
    + (info.expired ? " · 已过期" : " · 剩余 " + info.detailText);
  return badge;
}

function characterIdentity(character, includeMeta = true, zone = null) {
  const { name, uid } = Tracker.getCharacterIdentity(character);
  const identity = make("span", "character-identity",
    make("span", "character-avatar", nameBadge(name, "角")),
    characterCopyButton("角色名", name, make("strong", "character-name", name))
  );
  const profile = [
    character.level && "等级 " + character.level,
    character.power && "战力 " + character.power,
  ].filter(Boolean);
  if (uid || profile.length) {
    const details = make("small", "character-details");
    if (uid) details.append(characterCopyButton("UID", uid, make("span", "character-uid", "UID " + uid)));
    if (profile.length) details.append(make("span", "", profile.join(" · ")));
    identity.append(details);
  }
  if (!includeMeta) return identity;
  const anthem = Tracker.getCharacterAnthem(zone, character);
  const jinquan = Tracker.jinquanStatuses(character);
  const hasBadges = Boolean(
    character.job || character.resistance || anthem.hasAny || jinquan.length || character.tags?.length || character.archived
  );
  if (!hasBadges && !character.note) return identity;
  const block = make("div", "character-identity-block", identity);
  if (hasBadges) {
    const badges = make("div", "character-meta-badges");
    if (character.job) badges.append(make("span", "character-badge character-badge--job", character.job));
    if (character.resistance) {
      const res = make("span", "character-badge character-badge--resistance", "抗魔 " + character.resistance);
      res.title = "角色抗魔值 " + character.resistance;
      badges.append(res);
    }
    if (anthem.grand) badges.append(anthemBadge("grand", anthem.grand));
    if (anthem.small) badges.append(anthemBadge("small", anthem.small));
    for (const label of jinquan) badges.append(make("span", "character-badge character-badge--jinquan", label));
    for (const tag of character.tags || []) {
      badges.append(make("span", "character-badge character-badge--tag", tag));
    }
    if (character.archived) badges.append(make("span", "character-badge character-badge--archived", "已归档"));
    block.append(badges);
  }
  if (character.note) block.append(make("p", "character-note", character.note));
  return block;
}

function hasJinquanData(character) {
  return Tracker.JINQUAN_FIELDS.some(({ key }) => character[key] !== undefined);
}

function jinquanActive() {
  return state.activeServer === "regular" || currentServer().activeRaids.some(Tracker.isJinquanRaid);
}

function jinquanEntry(account, zone, character) {
  const control = entryButton("金权消极", "edit-jinquan", account, zone, character);
  control.setAttribute("aria-haspopup", "dialog");
  control.setAttribute("aria-controls", "jinquan-dialog");
  return control;
}

function characterActions(account, zone, character) {
  const charIndex = zone.characters.findIndex((item) => item.id === character.id);
  const totalChars = zone.characters.length;
  const actions = [
    entryButton("编辑资料", "edit-character", account, zone, character),
  ];
  if (currentTool() === "raids" && (jinquanActive() || hasJinquanData(character))) {
    actions.push(jinquanEntry(account, zone, character));
  }
  if (state.activeServer === "regular" && currentTool() === "raids" && !Tracker.getCharacterRaidQuota(character)) {
    actions.push(entryButton("设置角色额度", "edit-character-quota", account, zone, character));
  }
  if (preferences[state.activeServer].sort === "default" && totalChars > 1) {
    if (charIndex > 0) actions.push(entryButton("上移", "move-character-up", account, zone, character));
    if (charIndex < totalChars - 1) actions.push(entryButton("下移", "move-character-down", account, zone, character));
  }
  if (account.zones.length > 1) {
    actions.push(entryButton("移动区服", "move-character", account, zone, character));
  }
  actions.push(entryButton("删除", "delete-character", account, zone, character));
  return actions;
}

function raidCanRecord(account, character, raid) {
  return Boolean(
    raid && !Tracker.isCharacterArchived(character) && !Tracker.isRaidIgnored(character, raid.name) &&
    Tracker.raidClearBlockers(account, character, raid).length === 0
  );
}

function raidAvailability(account, character, raid) {
  const ignored = Tracker.isRaidIgnored(character, raid.name);
  const blockers = Tracker.raidClearBlockers(account, character, raid);
  const limitNotice = blockers.length ? blockers.map((key) => RAID_LIMIT_LABELS[key]).join("、") + "额度已用完" : "";
  const reason = ignored ? "该角色已忽略此团本，可在编辑资料中恢复"
    : Tracker.isCharacterArchived(character) ? "已归档" : limitNotice;
  return { ignored, limitNotice, reason };
}

function renderRaidAvailability(entry, account, character, raid) {
  const { ignored, limitNotice, reason } = raidAvailability(account, character, raid);
  const record = entry.querySelector(".raid-toggle");
  const notice = entry.querySelector(".raid-blockers");
  entry.classList.toggle("is-ignored", ignored);
  if (record) {
    record.querySelector(".raid-record-label").textContent = ignored ? "已忽略" : "记 1 次";
    record.disabled = Boolean(reason);
    record.title = reason;
  }
  notice.hidden = !limitNotice;
  notice.textContent = limitNotice;
}

function renderRaid(account, zone, character, raid, defaultMaximum, adjustOnly = false) {
  const maxAttempts = Tracker.raidLimit(defaultMaximum, raid);
  const data = { ...entryData(account, zone, character), raid: raid.name };
  const label = entryName(account, zone, character) + " " + raid.name;
  const name = make("span", "raid-name", raid.name);
  const record = adjustOnly ? name : button("", "raid-toggle", { ...data, action: "raid" });
  if (!adjustOnly) {
    record.append(name, make("small", "raid-record-label", "记 1 次"));
    record.setAttribute("aria-label", label + " 记录通关 1 次");
    if (needsJinquanChoice(character, raid)) record.setAttribute("aria-haspopup", "dialog");
  }

  const input = make("input", "");
  input.type = "number";
  input.inputMode = "numeric";
  input.min = "0";
  input.max = String(maxAttempts);
  input.step = "1";
  input.value = String(raid.remaining);
  input.setAttribute("aria-label", label + " 剩余次数");
  Object.assign(input.dataset, data, { field: "remaining" });

  const minus = button("−", "attempt-adjust", { ...data, action: "remaining-minus" });
  const plus = button("+", "attempt-adjust", { ...data, action: "remaining-plus" });
  minus.disabled = raid.remaining <= 0;
  plus.disabled = raid.remaining >= maxAttempts;
  minus.setAttribute("aria-label", label + " 减少一次剩余次数");
  plus.setAttribute("aria-label", label + " 增加一次剩余次数");
  minus.title = plus.title = "手工校正角色单本余额";

  const denominator = button("/ " + maxAttempts, "role-raid-limit", { ...data, action: "edit-raid-quota" });
  denominator.title = "修改剩余次数和上限";
  denominator.setAttribute("aria-label", label + " 修改次数，上限 " + maxAttempts);
  denominator.setAttribute("aria-haspopup", "dialog");
  const details = make("div", "raid-record-details");
  const count = Tracker.getRaidClears(raid).length;
  if (count) {
    const history = button("今日 " + count + " 次 · 明细", "button button--quiet raid-clears-trigger", { ...data, action: "raid-clears" });
    history.setAttribute("aria-label", label + " 今日 " + count + " 笔通关记录");
    history.setAttribute("aria-haspopup", "dialog");
    details.append(history);
  }
  details.append(make("small", "raid-blockers"));
  const entry = make("div", "raid-entry",
    make("div", "raid-row", record, make("div", "remaining-field", minus, input, plus, denominator)),
    details
  );
  renderRaidAvailability(entry, account, character, raid);
  return entry;
}

function characterQuotaButton(account, zone, character, quota) {
  const edit = entryButton("总奖励", "edit-character-quota", account, zone, character);
  edit.className = "button button--quiet character-reward-quota";
  edit.append(quotaValue(quota));
  edit.setAttribute("aria-label", entryName(account, zone, character) + " 设置角色总奖励额度，剩余 "
    + quota.remaining + " 次，上限 " + quota.maxAttempts);
  return edit;
}

function renderCharacter(account, zone, character, maxAttempts) {
  const actions = make("div", "character-actions",
    entryMenu(account, zone, character, ...characterActions(account, zone, character)));
  const tone = "character-tone-" + toneIndex(character.id, 8);
  const archivedClass = character.archived ? " is-archived" : "";
  if (currentTool() === "stamina") {
    return make("div", "stamina-row " + tone + archivedClass,
      characterIdentity(character, true, zone), staminaButton(account, zone, character), actions);
  }
  const quota = Tracker.getCharacterRaidQuota(character);
  if (state.activeServer === "regular" && quota) actions.prepend(characterQuotaButton(account, zone, character, quota));
  return make("div", "character-card " + tone + archivedClass,
    make("div", "character-header", characterIdentity(character, true, zone), actions),
    make("div", "raid-list", ...character.raids.map((raid) => renderRaid(account, zone, character, raid, maxAttempts)))
  );
}

function tableRaidCell(account, zone, character, raid, maxAttempts) {
  if (!raid) return make("td", "raid-filtered", "—");
  const max = Tracker.raidLimit(maxAttempts, raid);
  const count = Tracker.getRaidClears(raid).length;
  const { ignored, limitNotice, reason } = raidAvailability(account, character, raid);
  const record = button("", "raid-toggle table-record", {
    ...entryData(account, zone, character), action: editingCounts ? "edit-raid-quota" : "raid", raid: raid.name,
  });
  record.disabled = !editingCounts && Boolean(reason);
  record.title = editingCounts ? "修改剩余次数和上限" : reason || "记录通关 1 次";
  if (editingCounts || needsJinquanChoice(character, raid)) record.setAttribute("aria-haspopup", "dialog");
  record.setAttribute("aria-label", entryName(account, zone, character) + " " + raid.name
    + " 剩余 " + raid.remaining + " / " + max + "，今日 " + count + " 次，" + record.title);
  if (ignored && !editingCounts) {
    record.append("已忽略");
  } else {
    record.append(make("span", "table-balance", String(raid.remaining), make("small", "", " / " + max)));
    if (count) record.append(make("small", "table-today", "今日 " + count + " 次"));
    if (raid.remaining && limitNotice) record.append(make("small", "table-blocked", "额度用尽"));
  }
  return make("td", "", record);
}

function renderRaidTable(account, zone, characters, maxAttempts) {
  // 搜索和“仅待打”可能让每行只剩下不同的副本，列顺序始终跟随当前服。
  const visible = new Set(characters.flatMap((character) => character.raids.map((raid) => raid.name)));
  const names = currentServer().activeRaids.filter((name) => visible.has(name));
  const header = make("tr", "", make("th", "table-role", "角色"),
    ...names.map((name) => make("th", "", name)),
    make("th", "table-stamina", "体力"), make("th", "table-more", "更多"));
  for (const cell of header.cells) cell.scope = "col";
  const body = make("tbody", "");
  for (const character of characters) {
    const identity = make("th", "table-role", characterIdentity(character, true, zone));
    identity.scope = "row";
    const quota = Tracker.getCharacterRaidQuota(character);
    if (state.activeServer === "regular" && quota) identity.append(characterQuotaButton(account, zone, character, quota));
    const stamina = staminaButton(account, zone, character, true);
    const more = button("⋯", "menu-trigger", { ...entryData(account, zone, character), action: "role-tools" });
    more.setAttribute("aria-label", entryName(account, zone, character) + " 更多操作");
    more.setAttribute("aria-haspopup", "dialog");
    const raids = new Map(character.raids.map((raid) => [raid.name, raid]));
    body.append(make("tr", "character-tone-" + toneIndex(character.id, 8) + (character.archived ? " is-archived" : ""),
      identity, ...names.map((name) => tableRaidCell(account, zone, character, raids.get(name), maxAttempts)),
      make("td", "", stamina), make("td", "", more)));
  }
  const table = make("table", "raid-table", make("thead", "", header), body);
  table.style.setProperty("--raid-columns", String(names.length));
  table.setAttribute("aria-label", zone.name + " 副本剩余次数与体力");
  return make("div", "raid-table-wrap", table);
}

function renderRoleTools() {
  const { server, account, zone, character } = records(roleToolsRef);
  if (!character || roleToolsRef.server !== state.activeServer) {
    roleTools.close();
    return;
  }
  byId("role-tools-title").replaceChildren(characterIdentity(character, false));
  byId("role-tools-raids").replaceChildren(...character.raids.map((raid) =>
    renderRaid(account, zone, character, raid, server.maxAttempts, true)));
  byId("role-tools-actions").replaceChildren(...characterActions(account, zone, character));
}

byId("close-role-tools").addEventListener("click", () => roleTools.close());

function zoneAnthemButton(account, zone, info) {
  const label = info.expired ? "大赞歌已过期" : "大赞歌 " + info.shortText;
  const cls = "button button--quiet zone-anthem-pill"
    + (info.expired ? " is-expired" : info.expiringSoon ? " is-soon" : "");
  const btn = button("", cls, { ...entryData(account, zone), action: "edit-zone-anthem" });
  btn.append(make("span", "", label));
  btn.title = "该区所有角色共享大赞歌" + (info.expired ? "（已过期）" : " · 剩余 " + info.detailText) + " · 点击修改";
  btn.setAttribute("aria-label", entryName(account, zone) + " " + label + "，点击修改大赞歌");
  btn.setAttribute("aria-haspopup", "dialog");
  return btn;
}

function renderZone(account, zone, characters, maxAttempts) {
  const grandAnthem = Tracker.getAnthemState(zone.grandAnthemExpiresAt);
  const zoneActions = make("div", "zone-actions");
  if (grandAnthem) zoneActions.append(zoneAnthemButton(account, zone, grandAnthem));
  zoneActions.append(
    entryMenu(account, zone, null,
      entryButton("＋ 添加角色", "add-character", account, zone),
      entryButton("设置大赞歌", "edit-zone-anthem", account, zone),
      entryButton("改名", "rename-zone", account, zone),
      entryButton("删除", "delete-zone", account, zone)
    )
  );
  const header = make("div", "zone-header",
    make("div", "zone-heading",
      make("span", "entry-kind entry-kind--zone", "区服"),
      make("strong", "zone-name", zone.name),
      make("small", "", zone.characters.length + " 个角色")
    ),
    zoneActions
  );
  const list = tableView() && characters.length
    ? renderRaidTable(account, zone, characters, maxAttempts)
    : make("div", currentTool() === "stamina" ? "stamina-list" : "character-list",
      ...characters.map((character) => renderCharacter(account, zone, character, maxAttempts))
    );
  if (!characters.length) list.append(entryButton("＋ 添加角色", "add-character", account, zone));
  const card = make("section", "zone-card", header, list);
  card.dataset.zone = zone.id;
  card.setAttribute("aria-label", "区服 " + zone.name);
  return card;
}

function accountProgress(account, collapsed) {
  const characters = account.zones.flatMap((zone) => zone.characters);
  if (!collapsed) return account.zones.length + " 个区服 · " + characters.length + " 个角色";
  const activeCharacters = characters.filter((character) => !Tracker.isCharacterArchived(character));
  if (currentTool() === "stamina") {
    const pending = activeCharacters.filter((character) => !character.staminaDone).length;
    return "体力待刷 " + pending;
  }
  const raids = activeCharacters.reduce((sum, character) => (
    sum + character.raids.filter((raid) => raidCanRecord(account, character, raid)).length
  ), 0);
  return "副本待打 " + raids;
}

function quotaValue(quota) {
  const value = make("strong", "account-raid-quota-value", quota.remaining + " / " + quota.maxAttempts);
  value.title = "剩余 " + quota.remaining + " 次，上限 " + quota.maxAttempts + " 次";
  value.dataset.empty = String(quota.remaining === 0);
  return value;
}

function accountQuotaButton(account) {
  const total = Tracker.getAccountRaidQuota(account);
  const edit = button("", "button button--quiet account-quota-inline", { ...entryData(account), action: "edit-raid-quota" });
  const icon = make("span", "quota-edit-icon", "✎");
  icon.setAttribute("aria-hidden", "true");
  edit.append(make("span", "", "总奖励"), icon, quotaValue(total));
  edit.title = "点击设置账号团本额度";
  edit.setAttribute("aria-label", entryName(account) + " 设置额度，团本总奖励剩余 " + total.remaining + " 次，上限 " + total.maxAttempts);
  return edit;
}

function accountRaidQuotas(account) {
  const items = account.raidQuota.raids.map((quota) => make(
    "li", "account-raid-quota-item", make("span", "", quota.name), quotaValue(quota)
  ));
  return make("div", "account-raid-quotas", make("ul", "account-raid-quota-list", ...items));
}

function renderAccount(account, zones, maxAttempts, index, searching, singleScope = false) {
  const collapsed = !searching && !singleScope && preferences[state.activeServer].collapsed.includes(account.id);
  const heading = button("", "account-heading account-fold", { ...entryData(account), action: "toggle-account" });
  const contentId = "account-content-" + index;
  const indicator = make("span", "fold-indicator");
  indicator.setAttribute("aria-hidden", "true");
  heading.append(
    make("span", "account-avatar", nameBadge(account.name, "号")),
    make("span", "account-name-line",
      make("strong", "account-name", account.name)
    ),
    make("small", "account-progress", accountProgress(account, collapsed)),
    indicator
  );
  heading.setAttribute("aria-expanded", String(!collapsed));
  heading.setAttribute("aria-controls", contentId);
  heading.disabled = Boolean(searching || singleScope);
  const batch = entryButton("批量记录", "open-batch", account);
  batch.disabled = !account.zones.some((zone) => zone.characters.length);
  const more = [entryButton("＋ 添加区服", "add-zone", account), entryButton("改名", "rename-account", account)];
  const accounts = currentServer().accounts;
  const accountPos = accounts.findIndex((item) => item.id === account.id);
  if (accounts.length > 1) {
    if (accountPos > 0) more.push(entryButton("上移账号", "move-account-up", account));
    if (accountPos >= 0 && accountPos < accounts.length - 1) more.push(entryButton("下移账号", "move-account-down", account));
  }
  if (currentTool() === "stamina") {
    const characters = account.zones.flatMap((zone) => zone.characters).filter((c) => !Tracker.isCharacterArchived(c));
    if (characters.length) {
      const allDone = characters.every((character) => character.staminaDone);
      more.push(entryButton(allDone ? "取消全部已刷" : "本账号全部已刷", "stamina-all", account));
    }
  }
  if (currentTool() === "raids" && !batch.disabled &&
      (jinquanActive() || account.zones.some((zone) => zone.characters.some(hasJinquanData)))) {
    more.unshift(jinquanEntry(account));
  }
  more.push(entryButton("删除", "delete-account", account));
  const header = make("div", "account-header", heading,
    make("div", "account-actions",
      batch,
      entryMenu(account, null, null, ...more)
    )
  );
  const content = make("div", "account-content");
  if (!collapsed) {
    for (const { zone, characters } of zones) content.append(renderZone(account, zone, characters, maxAttempts));
    if (!zones.length) content.append(entryButton("＋ 添加区服", "add-zone", account));
  }
  content.id = contentId;
  content.hidden = collapsed;
  const card = make("article", "account-card account-tone-" + (accountPos % 6), header);
  card.dataset.account = account.id;
  card.dataset.toneIndex = String(index % 6);
  if (state.activeServer === "regular" && currentTool() === "raids") {
    heading.after(accountQuotaButton(account));
    if (!collapsed && account.raidQuota.raids.length) card.append(accountRaidQuotas(account));
  }
  card.append(content);
  card.setAttribute("aria-label", "账号 " + account.name);
  return card;
}

function powerScore(value) {
  if (typeof value !== "string" && typeof value !== "number") return -1;
  const raw = String(value).replace(/,/g, "").trim();
  const match = raw.match(/^(\d+(?:\.\d+)?)([万亿兆])?$/);
  if (!match) return -1;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return -1;
  const mult = match[2] === "万" ? 1e4 : match[2] === "亿" ? 1e8 : match[2] === "兆" ? 1e12 : 1;
  return num * mult;
}

function characterPendingCount(account, character, tool) {
  if (Tracker.isCharacterArchived(character)) return -1;
  if (tool === "stamina") return character.staminaDone ? 0 : 1;
  return character.raids.filter((raid) => raidCanRecord(account, character, raid)).length;
}

function sortCharacters(account, characters, sortMode, tool) {
  if (sortMode === "default" || characters.length < 2) return characters;
  return characters.slice().sort((left, right) => {
    const leftArch = Tracker.isCharacterArchived(left) ? 1 : 0;
    const rightArch = Tracker.isCharacterArchived(right) ? 1 : 0;
    if (leftArch !== rightArch) return leftArch - rightArch;
    if (sortMode === "power") return powerScore(right.power) - powerScore(left.power);
    if (sortMode === "resistance") return (right.resistance || 0) - (left.resistance || 0);
    if (sortMode === "level") return (right.level || 0) - (left.level || 0);
    if (sortMode === "pending") return characterPendingCount(account, right, tool) - characterPendingCount(account, left, tool);
    return 0;
  });
}

function serverHasArchived(server) {
  return server.accounts.some((account) => account.zones.some((zone) => zone.characters.some(Tracker.isCharacterArchived)));
}

const phoneToolbar = window.matchMedia("(max-width: 700px)");
function placeDisplayOptions() {
  const menu = byId("display-options");
  const options = [byId("role-sort"), raidView, byId("toggle-archived")];
  menu.open = false;
  menu.hidden = !phoneToolbar.matches;
  searchInput.placeholder = phoneToolbar.matches ? "角色名或 UID" : "全服搜索角色、UID、账号";
  if (phoneToolbar.matches) {
    byId("display-items").append(...options, byId("toggle-profile"));
  } else {
    menu.before(...options);
    byId("fold-all").after(byId("toggle-profile"));
  }
}
phoneToolbar.addEventListener("change", placeDisplayOptions);
placeDisplayOptions();

function accountScope() {
  if (currentSearch()) return null;
  const prefs = preferences[state.activeServer];
  return currentServer().accounts.find((account) => account.id === prefs.account);
}

function updateAccountTabsOverflow() {
  const picker = byId("account-picker");
  if (!picker || picker.hidden) return;
  const maxScroll = accountTabs.scrollWidth - accountTabs.clientWidth;
  picker.dataset.overflowLeft = String(maxScroll > 4 && accountTabs.scrollLeft > 4);
  picker.dataset.overflowRight = String(maxScroll > 4 && accountTabs.scrollLeft < maxScroll - 4);
}

function hasCollapsedAccounts(server, prefs) {
  return server.accounts.some(({ id }) => prefs.collapsed.includes(id));
}

function renderAccountTabs() {
  const { accounts } = currentServer();
  const hidden = currentTool() === "tasks" || !accounts.length;
  byId("account-picker").hidden = hidden;
  if (hidden) return;
  byId("account-count").textContent = String(accounts.length);
  const focused = accountTabs.contains(document.activeElement) ? document.activeElement.dataset.pick : null;
  const all = button("全部账号", "account-tab", { pick: "" });
  const staminaTool = currentTool() === "stamina";
  const tabs = accounts.map((account, index) => {
    const tab = button("", "account-tab account-tone-" + index % 6, { pick: account.id });
    const roles = account.zones.flatMap((zone) => zone.characters).filter((c) => !Tracker.isCharacterArchived(c));
    const pending = roles.reduce((sum, c) => sum + characterPendingCount(account, c, currentTool()), 0);
    const badge = make("span", "tab-pending");
    if (pending) {
      badge.dataset.done = "false";
      badge.append(make("span", "tab-pending-prefix", staminaTool ? "待刷 " : "待打 "), make("span", "tab-pending-count", String(pending)));
    } else if (roles.length) {
      badge.dataset.done = "true";
      const check = make("span", "tab-pending-check", "✓");
      check.setAttribute("aria-hidden", "true");
      badge.append(make("span", "tab-pending-prefix", staminaTool ? "已刷完" : "无待打"), check);
    }
    tab.append(make("span", "account-avatar", nameBadge(account.name, "号")),
      make("span", "tab-copy", make("strong", "", account.name), make("small", "", roles.length + " 个角色")),
      badge);
    tab.title = account.name;
    return tab;
  });
  const previous = accountTabs.querySelector("[aria-pressed=true]")?.dataset.pick ?? null;
  accountTabs.replaceChildren(all, ...tabs);
  markActiveAccount(previous);
  updateAccountTabsOverflow();
  if (focused !== null) [all, ...tabs].find((tab) => tab.dataset.pick === focused)?.focus({ preventScroll: true });
}

function markActiveAccount(previous = accountTabs.querySelector("[aria-pressed=true]")?.dataset.pick) {
  const selected = accountScope()?.id || "";
  let active;
  for (const tab of accountTabs.children) {
    tab.setAttribute("aria-pressed", String(tab.dataset.pick === selected));
    if (tab.dataset.pick === selected) active = tab;
  }
  if (!active || selected === previous) return;
  // 只滚动账号选择区，不改变整页的阅读位置。
  const { offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h } = active;
  if (x < accountTabs.scrollLeft) accountTabs.scrollLeft = x;
  else if (x + w > accountTabs.scrollLeft + accountTabs.clientWidth) accountTabs.scrollLeft = x + w - accountTabs.clientWidth;
  if (y < accountTabs.scrollTop) accountTabs.scrollTop = y;
  else if (y + h > accountTabs.scrollTop + accountTabs.clientHeight) accountTabs.scrollTop = y + h - accountTabs.clientHeight;
  updateAccountTabsOverflow();
}

accountTabs.addEventListener("scroll", updateAccountTabsOverflow, { passive: true });
window.addEventListener("resize", updateAccountTabsOverflow, { passive: true });

accountTabs.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-pick]");
  if (!tab) return;
  const prefs = preferences[state.activeServer];
  prefs.account = tab.dataset.pick;
  searches.delete(state.activeServer);
  searchInput.value = "";
  if (prefs.account) setCollapsed(prefs.account, false);
  else savePreferences();
  if (resetAtBoundary()) render();
  else renderAccounts();
  window.scrollTo({ top: 0, behavior: "instant" });
});

byId("fold-all").addEventListener("click", () => {
  const server = currentServer();
  const prefs = preferences[state.activeServer];
  prefs.collapsed = hasCollapsedAccounts(server, prefs) ? [] : server.accounts.map(({ id }) => id);
  savePreferences();
  renderAccounts();
});

byId("toggle-profile").addEventListener("click", () => {
  const prefs = preferences[state.activeServer];
  prefs.compact = !prefs.compact;
  savePreferences();
  renderAccounts();
});

byId("roster-actions").addEventListener("click", (event) => {
  if (event.target.closest("button")) byId("roster-actions").open = false;
});

function renderAccounts() {
  const server = currentServer();
  const prefs = preferences[state.activeServer];
  const filter = currentFilter();
  const term = currentSearch();
  const stamina = currentTool() === "stamina";
  const scope = accountScope();
  markActiveAccount();
  byId("accounts-title").textContent = term ? "全服搜索" : scope?.name || "账号与角色";
  byId("fold-all").hidden = Boolean(term || scope || server.accounts.length < 2);
  byId("fold-all").textContent = hasCollapsedAccounts(server, prefs) ? "全部展开" : "全部折叠";
  byId("toggle-profile").hidden = !server.accounts.length;
  byId("toggle-profile").setAttribute("aria-pressed", String(prefs.compact));
  byId("toggle-profile").textContent = prefs.compact ? "显示详情" : "精简显示";
  accountList.classList.toggle("compact-profiles", prefs.compact);
  const hasArchived = serverHasArchived(server);
  const archivedBtn = byId("toggle-archived");
  if (archivedBtn) {
    archivedBtn.hidden = !hasArchived;
    archivedBtn.setAttribute("aria-pressed", String(prefs.showArchived));
    archivedBtn.textContent = prefs.showArchived ? "隐藏已归档" : "显示已归档";
  }
  const sortSelect = byId("role-sort");
  if (sortSelect) {
    sortSelect.hidden = !server.accounts.length;
    sortSelect.value = prefs.sort;
  }
  searchInput.hidden = !server.accounts.length;
  searchClear.hidden = searchInput.hidden || !searchInput.value;
  searchClear.disabled = searchClear.hidden;
  const matches = (name) => searchKey(name).includes(term);
  const matchesCharacter = (character, zone) => {
    const anthem = Tracker.getCharacterAnthem(zone, character);
    const { name: cleanName, uid } = Tracker.getCharacterIdentity(character);
    return (
      matches(character.name) ||
      (cleanName !== character.name && matches(cleanName)) ||
      (uid && (matches(uid) || matches("uid" + uid) || matches("uid " + uid))) ||
      (character.job && matches(character.job)) ||
      (character.resistance && (matches(String(character.resistance)) || matches("抗魔" + character.resistance))) ||
      (anthem.grand?.active && matches("大赞歌")) ||
      (anthem.small?.active && matches("小赞歌")) ||
      (anthem.hasAny && matches("赞歌")) ||
      Tracker.jinquanStatuses(character).some(matches) ||
      (character.note && matches(character.note)) ||
      (character.tags && character.tags.some(matches))
    );
  };
  const cards = [];
  let matchingCharacters = 0;
  for (const account of scope ? [scope] : server.accounts) {
    const accountMatches = matches(account.name);
    const zones = account.zones.flatMap((zone) => {
      const zoneMatches = accountMatches || matches(zone.name);
      const filtered = zone.characters.flatMap((character) => {
        const archived = Tracker.isCharacterArchived(character);
        if (archived && !prefs.showArchived && !term) return [];
        const roleMatches = zoneMatches || matchesCharacter(character, zone);
        if (stamina) {
          return roleMatches && (filter !== "stamina" || (!archived && !character.staminaDone)) ? [character] : [];
        }
        if (roleMatches && filter === "all") return [character];
        const raids = character.raids.filter((raid) => (roleMatches || matches(raid.name)) &&
          (filter !== "raid" || raidCanRecord(account, character, raid)));
        return raids.length ? [{ ...character, raids }] : [];
      });
      const characters = sortCharacters(account, filtered, prefs.sort, currentTool());
      matchingCharacters += characters.length;
      return characters.length || (filter === "all" && zoneMatches) ? [{ zone, characters }] : [];
    });
    if (zones.length || (filter === "all" && accountMatches)) {
      cards.push(renderAccount(account, zones, server.maxAttempts, cards.length, Boolean(term), Boolean(scope)));
    }
  }
  if (!cards.length) {
    let title = "还没有账号";
    if (server.accounts.length) {
      title = characterTotal(scope ? { accounts: [scope] } : server) === 0 ? "还没有角色"
        : filter === "stamina" ? "没有待刷体力的角色" : "没有待打的副本";
    }
    if (term) title = "没有找到匹配的记录";
    const hint = term ? "换个关键词，或切换到「全部」查看。"
      : server.accounts.length
      ? "切换到「全部」可查看所有角色。"
      : "添加账号后，按区服管理角色、副本和体力。";
    cards.push(make("div", "empty-state", make("strong", "empty-title", title), make("p", "", hint)));
  }
  const results = term && !searchInput.hidden ? "全服匹配 " + matchingCharacters + " 个角色" : "";
  searchResults.hidden = !results;
  if (searchResults.textContent !== results) searchResults.textContent = results;
  byId("reset-daily").disabled = !characterTotal(server);
  byId("table-hint").hidden = !tableView() || !server.accounts.length;
  byId("table-instruction").textContent = editingCounts ? "点数字改剩余和上限" : "点数字记 1 次通关";
  byId("edit-counts").textContent = editingCounts ? "完成修改" : "修改次数";
  byId("edit-counts").setAttribute("aria-pressed", String(editingCounts));
  accountList.replaceChildren(...cards);
}

function visibleTasks(action) {
  return Array.from(accountList.querySelectorAll("button[data-action='" + action + "']:not(:disabled)"))
    .filter((control) => !control.closest("[hidden]"));
}

function render() {
  const focused = document.activeElement;
  const taskAction = currentFilter() !== "all" && focused?.matches(".raid-toggle, .stamina-toggle")
    ? focused.dataset.action : "";
  const taskIndex = taskAction ? visibleTasks(taskAction).indexOf(focused) : -1;
  const keyboardTaskFocus = taskIndex >= 0 && focused.matches(":focus-visible");
  const tool = currentTool();
  const search = searches.get(state.activeServer) || "";
  if (!composingSearch && searchInput.value !== search) searchInput.value = search;
  searchInput.setAttribute("aria-label", "全服搜索角色、UID、账号、区服或团本");
  document.body.dataset.server = state.activeServer;
  document.body.dataset.tool = tool;
  market?.selectServer(state.activeServer);
  for (const control of toolButtons) {
    control.setAttribute("aria-pressed", String(control.dataset.tool === tool));
  }
  for (const control of document.querySelectorAll("[data-select-server]")) {
    control.setAttribute("aria-pressed", String(control.dataset.selectServer === state.activeServer));
  }
  const serverLabel = Tracker.getServerDef(state.activeServer).label;
  byId("workspace-title").textContent = serverLabel;
  toolNav.setAttribute("aria-label", serverLabel + "记录工具");
  byId("workspace-subtitle").textContent = tool === "stamina"
    ? "北京时间 06:00 重置体力完成标记"
    : tool === "tasks"
      ? "每日项目 06:00 重置 · 每周项目周一 06:00 重置"
      : "北京时间 06:00 重置今日已打标记，保留副本剩余次数";
  const workToolbar = byId("work-toolbar");
  const customTasksPanel = byId("custom-tasks-panel");
  if (workToolbar) workToolbar.hidden = tool === "tasks";
  accountList.hidden = tool === "tasks";
  if (tool === "tasks") byId("table-hint").hidden = true;
  if (customTasksPanel) customTasksPanel.hidden = tool !== "tasks";
  renderStorageStatus();

  renderOverview();
  renderSettings();
  if (tool === "tasks") {
    byId("reset-daily").disabled = !characterTotal(currentServer());
    window.JingheFeatures?.renderTasksPanel();
  } else {
    renderFilters();
    renderAccounts();
  }
  if (raidCatalogDialog.open) renderRaidCatalog();
  if (restoreDialog.open) renderRaidRestorePreview();
  if (raidClearsDialog.open) renderRaidClearsDialog();
  if (roleTools.open) renderRoleTools();

  if (focused instanceof HTMLSelectElement && !focused.isConnected && focused.dataset.slot !== undefined) {
    const replacement = Array.from(byId("raid-controls").querySelectorAll("select"))
      .find((control) => control.dataset.slot === focused.dataset.slot);
    replacement?.focus({ preventScroll: true });
  }
  if (focused instanceof HTMLElement && !focused.isConnected && focused.matches("button, summary[data-menu]")) {
    const data = Object.entries(focused.dataset);
    if (data.length) {
      const scope = roleTools.open ? roleTools : document;
      const replacement = Array.from(scope.querySelectorAll("button[data-action], button[data-filter], summary[data-menu]"))
        .find((control) => data.every(([key, value]) => control.dataset[key] === value));
      if (replacement && !replacement.matches(":disabled") && !replacement.closest("[hidden]")) {
        replacement.focus({ preventScroll: true });
        return;
      }
      const tasks = taskIndex < 0 ? [] : visibleTasks(taskAction);
      const next = tasks[Math.min(taskIndex, tasks.length - 1)];
      if (next) next.focus({ preventScroll: !keyboardTaskFocus });
      else byId("filters").querySelector("[aria-pressed=true]")?.focus({ preventScroll: true });
    }
  }
}

function openAction(title, message, options, confirm) {
  pendingAction = confirm;
  pendingUidCheck = options.uidValidate || null;
  byId("action-title").textContent = title;
  const description = byId("action-message");
  description.hidden = !message;
  description.textContent = message || "";
  const nameField = byId("name-field");
  const input = byId("name-input");
  nameField.hidden = !options.nameLabel;
  byId("name-label").textContent = options.nameLabel || "";
  input.disabled = nameField.hidden;
  input.required = !nameField.hidden;
  input.maxLength = options.maxLength || 40;
  input.value = options.value || "";
  const uidField = byId("uid-field");
  const uidInput = byId("uid-input");
  if (uidField && uidInput) {
    uidField.hidden = !options.uidLabel;
    byId("uid-label").textContent = options.uidLabel || "UID（可选）";
    uidInput.disabled = uidField.hidden;
    uidInput.value = options.uidValue || "";
    uidInput.setCustomValidity("");
  }
  const choices = byId("choice-field");
  const select = byId("action-choice");
  choices.hidden = !options.choices;
  select.disabled = choices.hidden;
  byId("choice-label").textContent = options.choiceLabel || "";
  setChoices(select, options.choices || []);
  input.setCustomValidity("");
  const confirmButton = byId("confirm-action");
  confirmButton.textContent = options.confirmLabel || "确定";
  confirmButton.className = "button " + (options.danger ? "button--danger" : "button--primary");
  actionDialog.showModal();
  if (!nameField.hidden) {
    input.focus();
    input.select();
  } else if (!choices.hidden) {
    select.focus();
  }
}

function openName(title, label, value, confirm) {
  openAction(title, "", { nameLabel: label, value, confirmLabel: "保存" }, confirm);
}

byId("name-input").addEventListener("input", (event) => event.target.setCustomValidity(""));
byId("uid-input")?.addEventListener("input", (event) => event.target.setCustomValidity(""));
byId("cancel-action").addEventListener("click", () => actionDialog.close());
actionDialog.addEventListener("close", () => {
  if (!actionDialog.open) {
    pendingAction = null;
    pendingUidCheck = null;
  }
});
byId("action-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = byId("name-input");
  const name = input.value.trim();
  if (!input.disabled && !name) {
    input.focus();
    input.setCustomValidity("请输入名称");
    input.reportValidity();
    return;
  }
  const uidInput = byId("uid-input");
  let uidValue = "";
  if (uidInput && !uidInput.disabled) {
    const rawUid = uidInput.value.trim();
    if (rawUid) {
      const normalized = Tracker.normalizeCharacterUid(rawUid);
      const customError = pendingUidCheck ? pendingUidCheck(name, rawUid) : "";
      if (customError || !normalized) {
        uidInput.focus();
        uidInput.setCustomValidity(customError || "UID 仅支持数字、字母、下划线或连字符，最多 24 位");
        uidInput.reportValidity();
        return;
      }
      uidValue = normalized;
    }
  }
  const confirm = pendingAction;
  actionDialog.close();
  pendingAction = null;
  pendingUidCheck = null;
  if (confirm) confirm(name, byId("action-choice").value, uidValue);
});

function records(ref) {
  const server = state.servers[ref.server];
  const account = server.accounts.find((item) => item.id === ref.account);
  const zone = account?.zones.find((item) => item.id === ref.zone);
  const character = zone?.characters.find((item) => item.id === ref.character);
  const raid = character?.raids.find((item) => item.name === ref.raid);
  return { server, account, zone, character, raid };
}

for (const control of document.querySelectorAll("[data-select-server]")) {
  control.addEventListener("click", () => {
    const reset = resetAtBoundary();
    const server = control.dataset.selectServer;
    if (server !== state.activeServer) {
      if (composingSearch) searchInput.blur();
      composingSearch = false;
      editingCounts = false;
      state.activeServer = server;
      render();
    } else if (reset) {
      render();
    }
  });
}

for (const control of toolButtons) {
  control.addEventListener("click", () => {
    const reset = resetAtBoundary();
    const tool = control.dataset.tool;
    if (tool !== currentTool()) {
      changeTool(tool);
      render();
    } else if (reset) {
      render();
    }
  });
}

raidView.addEventListener("click", (event) => {
  const view = event.target.closest("button[data-view]")?.dataset.view;
  if (!view || view === preferences[state.activeServer].raidView) return;
  editingCounts = false;
  preferences[state.activeServer].raidView = view;
  savePreferences();
  resetAtBoundary();
  render();
});

byId("filters").addEventListener("click", (event) => {
  const filter = event.target.closest("button[data-filter]")?.dataset.filter;
  if (!filter) return;
  const reset = resetAtBoundary();
  const changed = filter !== currentFilter();
  if (changed) changeFilter(filter);
  if (reset) {
    render();
  } else if (changed) {
    renderFilters();
    renderAccounts();
  }
});

byId("raid-controls").addEventListener("click", (event) => {
  const control = event.target.closest("[data-action='toggle-catalog']");
  if (!control) return;
  resetAtBoundary();
  const result = Tracker.toggleActiveRaid(currentServer(), control.dataset.raid);
  if (!result.changed) {
    showToast(result.message);
    return;
  }
  editRecord(() => { state.servers[state.activeServer] = result.server; });
});

byId("raid-controls").addEventListener("change", (event) => {
  const control = event.target.closest("select[data-slot]");
  if (!control) return;
  const { slot } = control.dataset;
  const name = control.value;
  editRecord(() => {
    state.servers[state.activeServer] = Tracker.moveActiveRaid(currentServer(), Number(slot), name);
  });
});

byId("raid-mode").addEventListener("change", (event) => {
  const select = event.target;
  const mode = select.value;
  resetAtBoundary();
  const serverId = state.activeServer;
  const server = state.servers[serverId];
  select.value = Tracker.getRaidMode(server);
  const apply = () => {
    resetAtBoundary();
    const result = Tracker.setRaidMode(state.servers[serverId], mode);
    if (!result.changed) {
      showToast(result.message);
      return;
    }
    state.servers[serverId] = result.server;
    const saved = saveState();
    render();
    showToast(saved ? "副本启用方式已更新" : "已更新，请导出备份");
  };
  if (mode === "pair" && server.activeRaids.length > 2) {
    const keep = server.activeRaids.slice(0, 2).join("、");
    openAction("切换为双副本轮换", "将保留「" + keep + "」，并清除其他已启用副本的次数和今日标记。", {
      danger: true, confirmLabel: "确认切换",
    }, apply);
  } else {
    apply();
  }
});

function setCatalogMessage(message) {
  const status = byId("catalog-message");
  status.textContent = message;
  status.hidden = !message;
}

function renderRaidCatalog() {
  const server = currentServer();
  const catalog = Tracker.getRaidCatalog(server);
  const minimum = Tracker.getRaidMode(server) === "pair" ? 2 : 1;
  byId("raid-catalog-title").textContent = Tracker.getServerDef(server.serverId).label + "副本管理";
  byId("raid-catalog-list").replaceChildren(...catalog.map((raid) => {
    const rename = button("改名", "button button--secondary", { action: "rename-catalog-raid", raid: raid.name });
    rename.setAttribute("aria-label", raid.name + " 改名");
    const remove = button("移除", "button button--quiet", { action: "remove-catalog-raid", raid: raid.name });
    remove.setAttribute("aria-label", raid.name + " 移除");
    remove.disabled = catalog.length <= minimum;
    if (remove.disabled) remove.title = "当前服至少保留 " + minimum + " 个副本";
    return make("div", "catalog-row",
      make("div", "catalog-identity",
        make("strong", "", raid.name),
        make("small", "", server.activeRaids.includes(raid.name) ? "已启用" : "未启用")
      ),
      make("div", "catalog-actions", rename, remove)
    );
  }));
}

function editRaidCatalog(serverId, apply, message) {
  resetAtBoundary();
  const result = apply(state.servers[serverId]);
  if (!result.changed) {
    setCatalogMessage(result.message || "副本设置没有变化");
    return false;
  }
  state.servers[serverId] = result.server;
  const saved = saveState();
  render();
  setCatalogMessage(saved ? message : message + "，请导出备份");
  return true;
}

byId("open-raid-catalog").addEventListener("click", () => {
  resetAtBoundary();
  renderRaidCatalog();
  setCatalogMessage("");
  byId("catalog-raid-name").value = "";
  raidCatalogDialog.showModal();
});
byId("close-raid-catalog").addEventListener("click", () => raidCatalogDialog.close());

byId("add-catalog-raid").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = byId("catalog-raid-name");
  const name = input.value.trim();
  if (!name) {
    input.focus();
    setCatalogMessage("请输入副本名称");
    return;
  }
  const added = editRaidCatalog(state.activeServer, (server) => Tracker.addRaid(server, name), "副本已添加，可在副本设置中启用。");
  if (added) input.value = "";
  input.focus();
});

byId("raid-catalog-list").addEventListener("click", (event) => {
  const control = event.target.closest("button[data-action]");
  if (!control) return;
  const name = control.dataset.raid;
  const serverId = state.activeServer;
  if (control.dataset.action === "rename-catalog-raid") {
    openName("修改副本名称", "副本名称", name, (next) => {
      if (editRaidCatalog(serverId, (server) => Tracker.renameRaid(server, name, next), "副本名称已更新。")) {
        byId("catalog-raid-name").focus();
      }
    });
    return;
  }
  const active = currentServer().activeRaids.includes(name);
  const message = active
    ? "移除「" + name + "」及该服所有角色的对应副本记录？"
    : "从副本目录中移除「" + name + "」？";
  openAction("移除副本", message, { danger: true, confirmLabel: "移除副本" }, () => {
    if (editRaidCatalog(serverId, (server) => Tracker.removeRaid(server, name), "副本已移除。")) {
      byId("catalog-raid-name").focus();
    }
  });
});

byId("edit-counts").addEventListener("click", () => {
  editingCounts = !editingCounts;
  if (resetAtBoundary()) render();
  else renderAccounts();
});

function openDefaultLimit() {
  const serverId = state.activeServer;
  const current = currentServer().maxAttempts;
  openAction(Tracker.getServerDef(serverId).label + " · 默认次数上限",
    "适用于本服所有跟随默认上限的角色团本。调低时只削减超出上限的剩余次数，调高不会自动补满。单独设置的上限不变。", {
      choiceLabel: "每个角色每个团本的上限",
      choices: Array.from({ length: 10 }, (_, i) => [String(i + 1), (i + 1) + " 次"]),
      confirmLabel: "保存上限",
    }, (_, value) => {
      const limit = Number(value);
      if (limit === current) return;
      editRecord(() => {
        state.servers[serverId] = Tracker.setMaxAttempts(state.servers[serverId], limit);
      }, "本服默认上限已改为 " + limit + " 次");
    });
  byId("action-choice").value = String(current);
}

byId("max-attempts").addEventListener("click", openDefaultLimit);
byId("table-limit").addEventListener("click", openDefaultLimit);

function raidRestorePlan() {
  const current = state.servers[restoreServerId];
  const accountId = byId("raid-restore-account").value;
  const raidName = byId("raid-restore-raid").value;
  const restoreTotal = restoreServerId === "regular" && byId("raid-restore-total").checked;
  const next = Tracker.resetRaidCycle(current, { accountId, raidName, restoreTotal });
  const changes = [];
  current.accounts.forEach((account, accountIndex) => {
    if (accountId && account.id !== accountId) return;
    const planned = next.accounts[accountIndex];
    const details = [];
    const quotas = [null, ...(account.raidQuota?.raids || []).map(({ name }) => name)];
    for (const name of quotas) {
      const previous = Tracker.getAccountRaidQuota(account, name);
      const updated = Tracker.getAccountRaidQuota(planned, name);
      if (previous && updated && previous.remaining !== updated.remaining) {
        details.push((name || "账号总奖励") + " " + previous.remaining + " → " + updated.remaining + "/" + updated.maxAttempts);
      }
    }
    const roles = new Map();
    account.zones.forEach((zone, zoneIndex) => {
      zone.characters.forEach((character, charIndex) => {
        const target = planned.zones[zoneIndex].characters[charIndex];
        const before = Tracker.getCharacterRaidQuota(character);
        const after = Tracker.getCharacterRaidQuota(target);
        if (before && after && before.remaining !== after.remaining) {
          details.push(character.name + "总奖励 " + before.remaining + " → " + after.remaining + "/" + after.maxAttempts);
        }
        for (let index = 0; index < character.raids.length; index += 1) {
          const oldRaid = character.raids[index];
          const newRaid = target.raids[index];
          if (oldRaid.remaining !== newRaid.remaining ||
              JSON.stringify(Tracker.getRaidClears(oldRaid)) !== JSON.stringify(Tracker.getRaidClears(newRaid))) {
            roles.set(oldRaid.name, (roles.get(oldRaid.name) || 0) + 1);
          }
        }
      });
    });
    for (const [name, count] of roles) details.push(name + "恢复 " + count + " 个角色");
    if (details.length) changes.push({ accountName: account.name, details });
  });
  return { next, changes };
}

function renderRaidRestorePreview() {
  if (!restoreServerId) return;
  const { changes } = raidRestorePlan();
  const preview = byId("raid-restore-preview");
  preview.replaceChildren(...(changes.length ? changes.map(({ accountName, details }) => make(
    "div", "", make("strong", "", accountName), make("p", "", details.join(" · "))
  )) : [make("p", "", "所选范围内的次数已满。")]));
  byId("confirm-raid-restore").disabled = !changes.length || recoveryWriting;
}

byId("restore-raids").addEventListener("click", () => {
  resetAtBoundary();
  restoreServerId = state.activeServer;
  const server = currentServer();
  const names = new Set([...server.activeRaids, ...server.accounts.flatMap((account) => (
    (account.raidQuota?.raids || []).map(({ name }) => name)
  ))]);
  setChoices(byId("raid-restore-account"), [["", "全部账号"], ...server.accounts.map(({ id, name }) => [id, name])]);
  setChoices(byId("raid-restore-raid"), [["", "全部团本"], ...Array.from(names, (name) => [name, name])]);
  byId("raid-restore-total-field").hidden = restoreServerId !== "regular";
  byId("raid-restore-total").checked = true;
  byId("raid-restore-message").hidden = true;
  renderRaidRestorePreview();
  restoreDialog.showModal();
});

byId("raid-restore-account").addEventListener("change", renderRaidRestorePreview);
byId("raid-restore-total").addEventListener("change", renderRaidRestorePreview);
byId("raid-restore-raid").addEventListener("change", (event) => {
  byId("raid-restore-total").checked = !event.target.value;
  renderRaidRestorePreview();
});
byId("close-raid-restore").addEventListener("click", () => restoreDialog.close());
restoreDialog.addEventListener("cancel", (event) => {
  if (restoreDialog.getAttribute("aria-busy") === "true") event.preventDefault();
});
restoreDialog.addEventListener("close", () => {
  if (!restoreDialog.open) restoreServerId = null;
});
byId("raid-restore-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!restoreServerId || recoveryWriting) return;
  resetAtBoundary();
  const id = restoreServerId;
  const { next, changes } = raidRestorePlan();
  if (!changes.length) return;
  const status = byId("raid-restore-message");
  status.textContent = "正在保存恢复点和变更…";
  status.hidden = false;
  restoreDialog.setAttribute("aria-busy", "true");
  const controls = ["raid-restore-account", "raid-restore-raid", "raid-restore-total", "close-raid-restore"];
  for (const control of controls) byId(control).disabled = true;
  byId("confirm-raid-restore").disabled = true;
  try {
    Tracker.markRaidCycleReset(next, Date.now());
    const saved = await saveRestorable("恢复副本次数", {
      ...state,
      servers: { ...state.servers, [id]: next },
    });
    if (!saved) throw new Error("浏览器保存失败，请重试。");
    restoreDialog.close();
    render();
    showToast("已恢复所选范围的副本次数");
  } catch (error) {
    status.textContent = error.message;
    renderRaidRestorePreview();
  } finally {
    restoreDialog.removeAttribute("aria-busy");
    for (const control of controls) byId(control).disabled = false;
  }
});

byId("reset-daily").addEventListener("click", () => {
  closeMenus();
  byId("open-more").focus({ preventScroll: true });
  const serverId = state.activeServer;
  const label = Tracker.getServerDef(serverId).label;
  openAction("重置今日进度", "清除" + label + "的体力完成和今日已打标记，保留副本剩余次数。",
    { confirmLabel: "重置进度" }, async () => {
      resetAtBoundary();
      const next = Tracker.resetDailyProgress(state.servers[serverId]);
      try {
        const saved = await saveRestorable("重置今日进度", {
          ...state,
          servers: { ...state.servers, [serverId]: next },
        });
        if (!saved) throw new Error("浏览器保存失败，请重试。");
        render();
        showToast("今日进度已重置");
      } catch (error) {
        showToast(error.message);
      }
    });
});

byId("add-account").addEventListener("click", () => {
  const serverId = state.activeServer;
  if (currentServer().accounts.length >= Tracker.ACCOUNT_LIMIT) {
    showToast("该服最多可保存 " + Tracker.ACCOUNT_LIMIT + " 个账号");
    return;
  }
  openName("添加账号", "账号名称", "", (name) => {
    if (state.servers[serverId].accounts.length >= Tracker.ACCOUNT_LIMIT) {
      showToast("该服最多可保存 " + Tracker.ACCOUNT_LIMIT + " 个账号");
      return;
    }
    changeFilter("all");
    const account = Tracker.createAccount(name, serverId);
    searches.delete(serverId);
    preferences[serverId].account = account.id;
    savePreferences();
    editRecord(() => state.servers[serverId].accounts.push(account), "账号已添加");
  });
});

function characterTotal(server) {
  return server.accounts.reduce((total, account) => (
    total + account.zones.reduce((count, zone) => count + zone.characters.length, 0)
  ), 0);
}

function applyRecordChange(ref, target, after) {
  const before = Object.fromEntries(Object.keys(after).map((field) => [field, target[field]]));
  Object.assign(target, after);
  return { ref, before, after };
}

function needsJinquanChoice(character, raid) {
  return Tracker.isJinquanRaid(raid?.name) &&
    Tracker.JINQUAN_FIELDS.some(({ key }) => Tracker.canAddJinquan(character, key));
}

// A dialog may stay open across a daily reset, a sync or an edit in another tab.
function jinquanSnapshot(character, raid) {
  return JSON.stringify([state.dailyDate, raid.remaining, Tracker.getRaidClears(raid).map(({ id }) => id),
    ...Tracker.JINQUAN_FIELDS.map(({ key }) => character[key])]);
}

function openJinquanClear(ref, { character, zone, raid }, sourceControl) {
  const snapshot = jinquanSnapshot(character, raid);
  const identity = Tracker.getCharacterIdentity(character);
  byId("jinquan-clear-title").textContent = "记录" + raid.name + "通关";
  byId("jinquan-clear-role").replaceChildren(make("strong", "", identity.name),
    make("span", "", [zone.name, identity.uid && "UID " + identity.uid].filter(Boolean).join(" · ")));
  const options = byId("jinquan-clear-options");
  function choice(key, label, detail) {
    const control = button("", "jinquan-choice", { jinquan: key });
    control.append(make("strong", "", label), make("span", "", detail));
    control.addEventListener("click", () => {
      if (!jinquanClearDialog.open) return;
      jinquanClearDialog.close();
      resetAtBoundary();
      const current = records(ref);
      if (!raidCanRecord(current.account, current.character, current.raid) ||
          jinquanSnapshot(current.character, current.raid) !== snapshot) {
        render();
        showToast("角色或次数已更新，请重新确认");
        return;
      }
      recordProgress(ref, current, sourceControl, key);
    });
    return control;
  }
  options.replaceChildren(choice("", "仅通关", "消极次数不变"));
  for (const { key, label, status } of Tracker.JINQUAN_FIELDS) {
    if (!Tracker.canAddJinquan(character, key)) {
      options.append(make("div", "jinquan-choice is-full", make("strong", "", status), make("span", "", "已满 " + Tracker.JINQUAN_LIMIT + " 次")));
      continue;
    }
    const previous = character[key];
    const next = (previous ?? 0) + 1;
    const detail = (previous === undefined ? "未记录" : previous + " 次") + " → " +
      (next === Tracker.JINQUAN_LIMIT ? status : next + " 次");
    options.append(choice(key, label + " +1", detail));
  }
  jinquanClearDialog.showModal();
}

byId("jinquan-clear-cancel").addEventListener("click", () => jinquanClearDialog.close());
jinquanClearDialog.addEventListener("close", () => {
  if (!jinquanClearDialog.open) byId("jinquan-clear-options").replaceChildren();
});

function recordProgress(ref, record, sourceControl = null, jinquanKey = "") {
  const { server, account, character, raid } = record;
  const prefs = preferences[state.activeServer];
  const canPatchInPlace = currentFilter() === "all" && !currentSearch() && prefs.sort !== "pending";
  if (ref.raid) {
    if (!raid) return;
    const clearId = Tracker.recordRaidClear(server, account, character, raid, jinquanKey);
    if (clearId) {
      const field = Tracker.JINQUAN_FIELDS.find(({ key }) => key === jinquanKey);
      const message = field ? "已记录通关 · " + field.label + " 消极 +1" : "已记录 1 次通关";
      recordCompletion([{ ref, clearId }], message, {
        afterSave: canPatchInPlace ? () => {
          const oldCard = Array.from(accountList.querySelectorAll(".account-card"))
            .find((el) => el.dataset.account === account.id);
          if (!oldCard) { render(); return; }
          const toneIndexValue = Number(oldCard.dataset.toneIndex || 0);
          const zones = account.zones.map((zone) => {
            const list = zone.characters.filter((item) => prefs.showArchived || !Tracker.isCharacterArchived(item));
            return { zone, characters: sortCharacters(account, list, prefs.sort, currentTool()) };
          });
          const nextCard = renderAccount(account, zones, server.maxAttempts, toneIndexValue, false, Boolean(accountScope()));
          const wasFocused = sourceControl && document.activeElement === sourceControl;
          const offsets = Array.from(oldCard.querySelectorAll(".raid-table-wrap"), (table) => table.scrollLeft);
          oldCard.replaceWith(nextCard);
          nextCard.querySelectorAll(".raid-table-wrap").forEach((table, i) => {
            table.scrollLeft = offsets[i] || 0;
          });
          if (wasFocused) {
            const replacement = Array.from(nextCard.querySelectorAll("button[data-action='raid']"))
              .find((btn) => btn.dataset.zone === ref.zone && btn.dataset.character === ref.character && btn.dataset.raid === ref.raid);
            replacement?.focus({ preventScroll: true });
          }
          renderOverview();
        } : undefined,
      });
    } else {
      render();
    }
  } else if (character) {
    const staminaDone = !character.staminaDone;
    const change = applyRecordChange(ref, character, { staminaDone });
    recordCompletion([change], staminaDone ? "已记录体力完成" : "已取消体力完成标记", {
      afterSave: canPatchInPlace && sourceControl ? () => {
        sourceControl.setAttribute("aria-pressed", String(staminaDone));
        const check = sourceControl.querySelector(".task-check");
        if (check) check.textContent = staminaDone ? "✓" : "";
        const badge = sourceControl.querySelector(".stamina-status-badge, .table-status");
        if (badge) badge.textContent = staminaDone ? "已刷" : "待刷";
        renderOverview();
      } : undefined,
    });
  }
}

function renderRaidClearsDialog() {
  const { raid, character } = records(raidClearsContext);
  const clears = raid ? Tracker.getRaidClears(raid) : [];
  const list = byId("raid-clears-list");
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.clearId : "";
  byId("raid-clears-title").textContent = raid ? raid.name + "通关记录" : "通关记录";
  byId("raid-clears-summary").textContent = raid
    ? "角色「" + character.name + "」今日记录 " + clears.length + " 笔。"
    : "当前记录已更新。";
  const entries = clears.map(({ id, recordedAt, jinquan }, index) => {
    const label = "第 " + (index + 1) + " 笔";
    const undo = button("撤销", "button button--secondary", { clearId: id });
    undo.setAttribute("aria-label", "撤销" + label + "通关记录");
    const time = recordedAt === undefined ? "" : clearTime.format(recordedAt);
    const field = Tracker.JINQUAN_FIELDS.find(({ key }) => key === jinquan?.key);
    const detail = field ? field.label + " 消极 +1" + (jinquan.before === undefined ? "（已更正）" : "") : "";
    const note = [time, detail].filter(Boolean).join(" · ");
    return make("li", "raid-clear-record", make("div", "",
      make("strong", "", label), note ? make("small", "", note) : ""
    ), undo);
  });
  list.replaceChildren(...(entries.length ? entries.reverse() : [make("li", "dialog-message", "今日暂无通关记录。")]));
  if (focused) {
    const buttons = Array.from(list.querySelectorAll("[data-clear-id]"));
    (buttons.find((item) => item.dataset.clearId === focused) || buttons[0] || byId("close-raid-clears")).focus();
  }
}

function openRaidClears(ref) {
  raidClearsContext = ref;
  renderRaidClearsDialog();
  raidClearsDialog.showModal();
}

byId("close-raid-clears").addEventListener("click", () => raidClearsDialog.close());
raidClearsDialog.addEventListener("close", () => { if (!raidClearsDialog.open) raidClearsContext = null; });
byId("raid-clears-list").addEventListener("click", (event) => {
  const action = event.target.closest("button[data-clear-id]");
  if (!action || !raidClearsContext) return;
  resetAtBoundary();
  const { server, account, character, raid } = records(raidClearsContext);
  if (!Tracker.undoRaidClear(server, account, character, raid, action.dataset.clearId)) {
    render();
    byId("raid-clears-summary").textContent = "这笔记录已更新，请核对当前列表。";
    return;
  }
  const saved = saveState();
  render();
  byId("raid-clears-summary").textContent = saved ? "已撤销这笔通关记录。" : "已撤销，请导出备份。";
});

function toggleAccountStamina(ref, account) {
  const characters = account.zones.flatMap((zone) => zone.characters
    .filter((character) => !Tracker.isCharacterArchived(character))
    .map((character) => ({ zone, character })));
  if (!characters.length) return;
  const staminaDone = characters.some(({ character }) => !character.staminaDone);
  const changes = characters
    .filter(({ character }) => character.staminaDone !== staminaDone)
    .map(({ zone, character }) => applyRecordChange({ ...ref, zone: zone.id, character: character.id }, character, { staminaDone }));
  recordCompletion(changes, staminaDone ? "本账号体力已全部标记" : "已取消本账号全部体力标记");
}

function clampRemaining(value, maximum) {
  return Math.max(0, Math.min(maximum, Math.floor(value)));
}

function setRoleRemaining(server, raid, value) {
  const remaining = clampRemaining(value, Tracker.raidLimit(server, raid));
  if (remaining === raid.remaining) return;
  raid.remaining = remaining;
  Tracker.clearRaidCharge(raid);
}

function quotaEditRow(name, label, quota, fallback = "") {
  const row = make("div", "quota-edit-row", make("strong", "", label));
  row.dataset.raidName = name ?? "";
  for (const [field, title, minimum] of [["remaining", "剩余次数", 0], ["maxAttempts", "上限", 1]]) {
    const input = make("input", "");
    input.type = "number";
    input.step = "1";
    input.inputMode = "numeric";
    input.min = String(minimum);
    input.max = String(Number.MAX_SAFE_INTEGER);
    input.dataset.quotaField = field;
    input.defaultValue = quota?.[field] === undefined ? "" : String(quota[field]);
    if (field === "maxAttempts") input.placeholder = fallback;
    input.setAttribute("aria-label", label + " " + title);
    row.append(make("label", "dialog-field", make("span", "", title), input));
  }
  return row;
}

function openRaidQuota(ref, { server, account, character, raid }) {
  const characterTotal = ref.action === "edit-character-quota";
  if ((!raid && server.serverId !== "regular") || (ref.raid && !raid) || (characterTotal && !character)) return;
  quotaContext = ref;
  byId("raid-quota-error").hidden = true;
  let title;
  let description;
  let rows;
  if (characterTotal) {
    title = "角色总奖励额度";
    description = "角色「" + character.name + "」的所有团本共享这项额度。只填上限按满额保存。两项留空可取消。";
    rows = [quotaEditRow("character-total", "角色总奖励次数", Tracker.getCharacterRaidQuota(character), "例如 30")];
  } else if (raid) {
    title = "修改团本次数";
    description = "角色「" + character.name + "」。上限留空跟随本服默认值（" + server.maxAttempts
      + " 次）。校正不计通关，也不扣其他额度。";
    const row = quotaEditRow(raid.name, raid.name, raid, String(server.maxAttempts));
    const remaining = row.querySelector("[data-quota-field='remaining']");
    const limit = row.querySelector("[data-quota-field='maxAttempts']");
    remaining.required = true;
    const shortcuts = make("div", "count-shortcuts");
    const follow = button("跟随默认", "button button--quiet");
    follow.addEventListener("click", () => {
      limit.value = "";
      updateChoices();
    });
    function updateChoices() {
      const max = limit.value === "" ? server.maxAttempts : limit.valueAsNumber;
      const choices = [];
      if (Number.isInteger(max) && max >= 1 && max <= 10) {
        for (let i = 0; i <= max; i++) {
          const choice = button(String(i), "button button--secondary");
          choice.setAttribute("aria-label", "剩余 " + i + " 次");
          choice.addEventListener("click", () => {
            remaining.value = String(i);
            highlightRemaining();
          });
          choices.push(choice);
        }
      }
      shortcuts.replaceChildren(...choices, follow);
      follow.disabled = !limit.value;
      highlightRemaining();
    }
    function highlightRemaining() {
      for (const choice of shortcuts.querySelectorAll(".button--secondary")) {
        choice.setAttribute("aria-pressed", String(choice.textContent === remaining.value));
      }
    }
    limit.addEventListener("input", updateChoices);
    remaining.addEventListener("input", highlightRemaining);
    updateChoices();
    rows = [row, shortcuts];
  } else {
    title = "账号团本额度";
    description = "账号「" + account.name + "」。只填上限时按满额保存。单团本两项留空可取消该项额度。";
    rows = [
      quotaEditRow(null, "团本总奖励次数", Tracker.getAccountRaidQuota(account)),
      ...Tracker.getRaidCatalog(server).map(({ name }) => quotaEditRow(name, name, Tracker.getAccountRaidQuota(account, name))),
    ];
  }
  byId("save-raid-quota").textContent = raid ? "保存次数" : "保存额度";
  byId("raid-quota-title").textContent = title;
  byId("raid-quota-description").textContent = description;
  byId("raid-quota-fields").replaceChildren(...rows);
  raidQuotaDialog.showModal();
}

function readQuotaRow(row, defaultMaximum) {
  const remainingField = row.querySelector("[data-quota-field='remaining']");
  const maximumField = row.querySelector("[data-quota-field='maxAttempts']");
  if (remainingField.value === remainingField.defaultValue && maximumField.value === maximumField.defaultValue) return null;
  const name = row.dataset.raidName || null;
  if (defaultMaximum === undefined && name && !remainingField.value && !maximumField.value) return { name, quota: null };
  const override = maximumField.value ? maximumField.valueAsNumber : undefined;
  const maxAttempts = override ?? defaultMaximum;
  const remaining = remainingField.value ? remainingField.valueAsNumber : maxAttempts;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(remaining) || remaining < 0 || remaining > maxAttempts) {
    throw new Error("「" + row.querySelector("strong").textContent + "」请填写正整数上限，剩余次数须在 0 到上限之间。");
  }
  return { name, quota: { maxAttempts, remaining }, override };
}

byId("close-raid-quota").addEventListener("click", () => raidQuotaDialog.close());
raidQuotaDialog.addEventListener("close", () => {
  if (!raidQuotaDialog.open) quotaContext = null;
});
byId("raid-quota-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!quotaContext) return;
  resetAtBoundary();
  const { server, account, character, raid } = records(quotaContext);
  const characterTotal = quotaContext.action === "edit-character-quota";
  const error = byId("raid-quota-error");
  try {
    if (!account || (quotaContext.raid && !raid) || (characterTotal && !character)) {
      throw new Error("这条记录已更新，请重新打开额度设置。");
    }
    const rows = Array.from(byId("raid-quota-fields").querySelectorAll(".quota-edit-row"));
    const updates = rows.map((row) => readQuotaRow(row, raid ? Tracker.raidLimit(server) : undefined)).filter(Boolean);
    if (!updates.length) {
      raidQuotaDialog.close();
      return;
    }
    if (characterTotal) {
      Tracker.setCharacterRaidQuota(character, updates[0].quota);
    } else if (raid) {
      const [{ quota, override }] = updates;
      if (override === undefined) delete raid.maxAttempts;
      else raid.maxAttempts = override;
      setRoleRemaining(server, raid, quota.remaining);
    } else {
      const catalog = new Set(Tracker.getRaidCatalog(server).map(({ name }) => name));
      if (updates.some(({ name }) => name && !catalog.has(name))) {
        throw new Error("副本目录已更新，请重新打开额度设置。");
      }
      for (const { name, quota } of updates) Tracker.setAccountRaidQuota(account, name, quota);
    }
    const saved = saveState();
    raidQuotaDialog.close();
    render();
    const item = raid ? "团本次数" : "团本额度";
    showToast(item + (saved ? "已保存" : "已更新，请导出备份"));
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  }
});

function sameZoneName(account, name, exceptId) {
  const key = name.trim().toLocaleLowerCase();
  return account.zones.some((zone) => zone.id !== exceptId && zone.name.toLocaleLowerCase() === key);
}

function addZone(ref) {
  openName("添加区服", "区服名称", "", (name) => {
    resetAtBoundary();
    const { account } = records(ref);
    if (!account) return;
    if (sameZoneName(account, name)) {
      showToast("这个账号下已有同名区服");
      return;
    }
    changeFilter("all");
    setCollapsed(account.id, false);
    editRecord(() => records(ref).account.zones.push(Tracker.createZone(name)), "区服已添加");
  });
}

function addCharacter(ref) {
  const maximum = "该服最多可保存 " + Tracker.CHARACTER_LIMIT + " 个角色";
  if (characterTotal(records(ref).server) >= Tracker.CHARACTER_LIMIT) {
    showToast(maximum);
    return;
  }
  const splitNames = (value) => value.split(/[,，、\n]+/).map((item) => item.trim()).filter(Boolean);
  openAction("添加角色", "可一次添加多个角色，用逗号或顿号分隔；单个角色可同时填写 UID。", {
    nameLabel: "角色名称",
    value: "",
    uidLabel: "UID（可选）",
    uidValue: "",
    uidValidate: (rawName, rawUid) => (rawUid && splitNames(rawName).length > 1
      ? "一次添加多个角色时请将 UID 留空，可在各自资料中补充"
      : ""),
    confirmLabel: "保存",
    maxLength: 400,
  }, (raw, _choice, uid) => {
    resetAtBoundary();
    const { server, zone } = records(ref);
    if (!zone) return;
    const names = splitNames(raw);
    if (!names.length) return;
    if (names.some((item) => item.length > 40)) {
      showToast("单个角色名称最多 40 个字符");
      return;
    }
    if (characterTotal(server) + names.length > Tracker.CHARACTER_LIMIT) {
      showToast(maximum);
      return;
    }
    changeFilter("all");
    editRecord(() => {
      const current = records(ref);
      for (const name of names) {
        const character = Tracker.createCharacter(name, current.server.activeRaids, current.server.maxAttempts);
        if (uid && names.length === 1) character.uid = uid;
        current.zone.characters.push(character);
      }
    }, names.length > 1 ? "已添加 " + names.length + " 个角色" : "角色已添加");
  });
}

const entryLabels = { account: "账号", zone: "区服", character: "角色" };

function renameEntry(ref, kind) {
  const item = records(ref)[kind];
  if (!item) return;
  const label = entryLabels[kind];
  openName("修改" + label + "名称", label + "名称", item.name, (name) => {
    resetAtBoundary();
    const current = records(ref);
    if (!current[kind]) return;
    if (kind === "zone" && sameZoneName(current.account, name, current.zone.id)) {
      showToast("这个账号下已有同名区服");
      return;
    }
    editRecord(() => { records(ref)[kind].name = name; }, "名称已更新");
  });
}

function deleteEntry(ref, kind) {
  const item = records(ref)[kind];
  if (!item) return;
  const label = entryLabels[kind];
  const following = {
    account: "及其所有区服和角色",
    zone: "及该区所有角色",
    character: "及其进度",
  };
  openAction("删除" + label, "删除「" + item.name + "」" + following[kind] + "？", {
    danger: true, confirmLabel: "删除" + label,
  }, () => {
    editRecord(() => {
      const { server, account, zone } = records(ref);
      if (kind === "account") {
        server.accounts = server.accounts.filter((entry) => entry.id !== ref.account);
        if (preferences[ref.server].account === ref.account) preferences[ref.server].account = "";
        setCollapsed(ref.account, false);
      } else if (kind === "zone" && account) {
        account.zones = account.zones.filter((entry) => entry.id !== ref.zone);
      } else if (zone) {
        zone.characters = zone.characters.filter((entry) => entry.id !== ref.character);
      }
    }, label + "已删除");
  });
}

function moveCharacter(ref) {
  const { account, zone, character } = records(ref);
  if (!zone || !character) return;
  const choices = account.zones.filter((entry) => entry.id !== zone.id)
    .map((entry) => [entry.id, entry.name]);
  if (!choices.length) return;
  openAction("移动角色", "把「" + character.name + "」从「" + zone.name + "」移到另一个区服。副本和体力进度会随角色移动。", {
    choiceLabel: "移到区服", choices, confirmLabel: "移动角色",
  }, (_name, destinationId) => {
    resetAtBoundary();
    const current = records(ref);
    const destination = current.account?.zones.find((entry) => entry.id === destinationId);
    if (!destination || !current.character || destination.id === ref.zone) {
      showToast("目标区服或角色已变更");
      return;
    }
    const characterToMove = current.character;
    current.zone.characters = current.zone.characters.filter((entry) => entry !== characterToMove);
    if (destination.characters.some((entry) => entry.id === characterToMove.id)) {
      characterToMove.id = Tracker.createId("character");
    }
    destination.characters.push(characterToMove);
    const saved = saveState();
    render();
    showToast("已移到「" + destination.name + "」" + (saved ? "" : "，请导出备份"));
  });
}

function closeMenus(except) {
  const moreMenu = byId("more-menu");
  if (except !== moreMenu) {
    moreMenu.hidden = true;
    byId("open-more").setAttribute("aria-expanded", "false");
  }
  for (const menu of document.querySelectorAll(".entry-menu[open]")) {
    if (except !== menu) menu.open = false;
  }
}

byId("open-more").addEventListener("click", () => {
  const moreMenu = byId("more-menu");
  const willOpen = moreMenu.hidden;
  closeMenus();
  if (willOpen) {
    moreMenu.hidden = false;
    byId("open-more").setAttribute("aria-expanded", "true");
  }
});

byId("open-font-settings").addEventListener("click", () => {
  closeMenus();
  fontDialog.querySelector(".font-preview-title").textContent = byId("workspace-title").textContent;
  fontDialog.showModal();
  fontDialog.querySelector(":checked")?.focus();
});

fontDialog.addEventListener("change", (event) => {
  const choice = event.target;
  if (!choice.matches('input[name="font-preset"]') || !FONT_PRESETS.has(choice.value)) return;
  applyFontPreset(choice.value);
  try {
    localStorage.setItem(FONT_KEY, choice.value);
    fontNote.textContent = defaultFontNote;
  } catch {
    fontNote.textContent = "字体已应用到当前页面，浏览器存储不可用。";
  }
});

fontDialog.addEventListener("close", () => byId("open-more").focus({ preventScroll: true }));

document.addEventListener("click", (event) => {
  const keep = event.target.closest(".more-wrap") ? byId("more-menu") : event.target.closest(".entry-menu[open]");
  closeMenus(keep);
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const menu = event.target.closest(".entry-menu[open]");
  if (menu) {
    event.preventDefault();
    menu.querySelector("summary").focus();
    closeMenus();
  } else if (!byId("more-menu").hidden) {
    event.preventDefault();
    closeMenus();
    byId("open-more").focus();
  }
});

accountList.addEventListener("click", handleRecordClick);
roleTools.addEventListener("click", handleRecordClick);

function handleRecordClick(event) {
  const control = event.target.closest("button[data-action]");
  if (!control) return;
  const menu = control.closest(".entry-menu[open]");
  if (menu) {
    menu.open = false;
    menu.querySelector("summary").focus({ preventScroll: true });
  }
  const reset = resetAtBoundary();
  const ref = { ...control.dataset, server: state.activeServer };
  const record = records(ref);
  if (!record.account) return;

  if (roleTools.open && !["remaining-minus", "remaining-plus"].includes(ref.action)) roleTools.close();
  switch (ref.action) {
    case "role-tools":
      if (!record.character) return;
      roleToolsRef = ref;
      renderRoleTools();
      roleTools.showModal();
      break;
    case "stamina":
    case "raid":
      if (ref.action === "raid" && needsJinquanChoice(record.character, record.raid)) {
        openJinquanClear(ref, record, control);
      } else {
        recordProgress(ref, record, control);
      }
      break;
    case "stamina-all":
      toggleAccountStamina(ref, record.account);
      break;
    case "remaining-minus":
    case "remaining-plus":
      if (record.raid) editRecord(() => {
        const { server, raid } = records(ref);
        if (raid) {
          const delta = ref.action === "remaining-plus" ? 1 : -1;
          setRoleRemaining(server, raid, raid.remaining + delta);
        }
      });
      break;
    case "edit-raid-quota":
    case "edit-character-quota":
      openRaidQuota(ref, record);
      break;
    case "raid-clears":
      if (reset) render();
      openRaidClears(ref);
      break;
    case "toggle-account": {
      const collapsed = control.getAttribute("aria-expanded") === "true";
      setCollapsed(ref.account, collapsed);
      render();
      break;
    }
    case "open-batch":
      openBatch(ref, record);
      break;
    case "add-zone":
      addZone(ref);
      break;
    case "add-character":
      addCharacter(ref);
      break;
    case "move-character":
      moveCharacter(ref);
      break;
    case "edit-jinquan":
      window.JingheFeatures?.openJinquan(ref);
      break;
    case "edit-character":
      window.JingheFeatures?.openCharacterEdit(ref);
      break;
    case "edit-zone-anthem":
      window.JingheFeatures?.openZoneAnthemEdit(ref);
      break;
    case "move-character-up":
    case "move-character-down":
      if (record.zone && record.character) editRecord(() => {
        const list = records(ref).zone?.characters;
        const idx = list ? list.findIndex((item) => item.id === ref.character) : -1;
        const nextIdx = ref.action === "move-character-up" ? idx - 1 : idx + 1;
        if (idx >= 0 && nextIdx >= 0 && nextIdx < list.length) {
          [list[idx], list[nextIdx]] = [list[nextIdx], list[idx]];
        }
      });
      break;
    case "move-account-up":
    case "move-account-down":
      editRecord(() => {
        const list = state.servers[state.activeServer].accounts;
        const idx = list.findIndex((item) => item.id === ref.account);
        const nextIdx = ref.action === "move-account-up" ? idx - 1 : idx + 1;
        if (idx >= 0 && nextIdx >= 0 && nextIdx < list.length) {
          [list[idx], list[nextIdx]] = [list[nextIdx], list[idx]];
        }
      });
      break;
    case "rename-account":
    case "rename-zone":
    case "rename-character":
      renameEntry(ref, ref.action.slice("rename-".length));
      break;
    case "delete-account":
    case "delete-zone":
    case "delete-character":
      deleteEntry(ref, ref.action.slice("delete-".length));
      break;
  }
}

accountList.addEventListener("change", handleRemainingChange);
roleTools.addEventListener("change", handleRemainingChange);

function handleRemainingChange(event) {
  const input = event.target.closest("input[data-field='remaining']");
  if (!input) return;
  const reset = resetAtBoundary();
  const { raid, server, account, character } = records({ ...input.dataset, server: state.activeServer });
  if (!raid) return;
  if (Number.isFinite(input.valueAsNumber)) {
    setRoleRemaining(server, raid, input.valueAsNumber);
    saveState();
  }
  input.value = String(raid.remaining);
  if (reset) {
    render();
    return;
  }
  if (roleTools.open) {
    renderAccounts();
  } else if (currentFilter() === "raid" && !raidCanRecord(account, character, raid)) {
    renderOverview();
    renderAccounts();
    return;
  }
  const row = input.closest(".raid-row");
  renderRaidAvailability(input.closest(".raid-entry"), account, character, raid);
  row.querySelector("[data-action='remaining-minus']").disabled = raid.remaining <= 0;
  row.querySelector("[data-action='remaining-plus']").disabled = raid.remaining >= Tracker.raidLimit(server, raid);
  renderOverview();
}

function setChoices(select, choices) {
  select.replaceChildren(...choices.map(([value, label]) => {
    const option = make("option", "", label);
    option.value = value;
    return option;
  }));
}

function openBatch(ref, { account, server }) {
  batchContext = { account: ref.account, server: ref.server };
  byId("batch-account").textContent = "账号「" + account.name + "」";
  const stamina = currentTool() === "stamina";
  byId("batch-title").textContent = stamina ? "批量记录体力" : "批量记录副本";
  byId("batch-kind-field").hidden = stamina;
  const choices = stamina ? [["stamina", "每日体力"]] : server.activeRaids.map((name) => ["raid:" + name, name]);
  setChoices(byId("batch-kind"), choices);
  renderBatchOptions();
  batchDialog.showModal();
}

function selectedBatchRaid() {
  const value = byId("batch-kind").value;
  return value.startsWith("raid:") ? value.slice("raid:".length) : null;
}

const batchJinquan = new WeakMap();

function batchJinquanRow(input, character, raid) {
  const { name, uid } = Tracker.getCharacterIdentity(character);
  const info = make("span", "", make("strong", "", name), make("span", "batch-jinquan-balance", "剩 " + raid.remaining + " 次"));
  const readings = make("small", "batch-jinquan-readings");
  const choice = make("select", "batch-jinquan-choice");
  choice.setAttribute("aria-label", name + (uid ? " UID " + uid : "") + " 金权消极");
  setChoices(choice, [["", "仅通关"]]);
  for (const { key, label, status } of Tracker.JINQUAN_FIELDS) {
    const available = Tracker.canAddJinquan(character, key);
    readings.append(make("span", available ? "" : "is-full", available
      ? label + " · " + (character[key] === undefined ? "—" : character[key] + "次") : status));
    const option = make("option", "", available ? label + " +1" : status + "（已满）");
    option.value = key;
    option.disabled = !available;
    choice.append(option);
  }
  batchJinquan.set(input, { choice, snapshot: jinquanSnapshot(character, raid), full: !needsJinquanChoice(character, raid) });
  info.append(readings);
  const rowLabel = make("label", "batch-option", input, info);
  if (uid) rowLabel.title = "UID " + uid;
  return make("div", "batch-jinquan", rowLabel, choice);
}

function batchInputs() {
  return Array.from(byId("batch-options").querySelectorAll("input[type='checkbox']"));
}

function batchRaidCapacity() {
  const raid = selectedBatchRaid();
  if (!batchContext || !raid) return Infinity;
  const { account } = records(batchContext);
  return Math.min(
    Tracker.getAccountRaidQuota(account)?.remaining ?? Infinity,
    Tracker.getAccountRaidQuota(account, raid)?.remaining ?? Infinity
  );
}

function updateBatchSelection() {
  const inputs = batchInputs();
  for (const input of inputs) {
    const item = batchJinquan.get(input);
    if (!item) continue;
    if (!input.checked) item.choice.value = "";
    item.choice.disabled = !input.checked || item.full;
  }
  const count = inputs.filter((input) => input.checked).length;
  const limit = Math.min(inputs.length, batchRaidCapacity());
  const selectAll = byId("batch-select-all");
  selectAll.disabled = limit === 0 && count === 0;
  selectAll.textContent = count && count >= limit ? "取消全选" : limit < inputs.length ? "选到额度上限" : "全选";
  byId("batch-selection").textContent = "已选 " + count + " 个角色" + (limit < inputs.length ? " · 最多可记录 " + limit + " 个" : "");
  const confirm = byId("batch-confirm");
  confirm.disabled = !count || count > limit;
  confirm.textContent = selectedBatchRaid() ? count + " 个角色各记 1 次" : "完成 " + count + " 个角色";
}

function renderBatchOptions() {
  if (!batchContext) return;
  const raidName = selectedBatchRaid();
  const { account } = records(batchContext);
  const groups = [];
  const isJinquan = Tracker.isJinquanRaid(raidName);
  byId("batch-jinquan-help").hidden = !isJinquan;
  byId("batch-jinquan-error").hidden = true;
  for (const zone of account?.zones || []) {
    const group = make("fieldset", "batch-group", make("legend", "", zone.name));
    for (const character of zone.characters) {
      const raid = raidName ? character.raids.find((entry) => entry.name === raidName) : null;
      if (raidName ? !raidCanRecord(account, character, raid) : (Tracker.isCharacterArchived(character) || character.staminaDone)) continue;
      const input = make("input", "");
      input.type = "checkbox";
      Object.assign(input.dataset, { zone: zone.id, character: character.id });
      if (isJinquan) {
        group.append(batchJinquanRow(input, character, raid));
      } else {
        const text = character.name + (raid ? " · 剩 " + raid.remaining + " 次" : "");
        group.append(make("label", "batch-option", input, make("span", "", text)));
      }
    }
    if (group.children.length > 1) groups.push(group);
  }
  const empty = make("p", "dialog-message", "这项没有可批量完成的角色。");
  byId("batch-options").replaceChildren(...(groups.length ? groups : [empty]));
  updateBatchSelection();
}

byId("batch-kind").addEventListener("change", renderBatchOptions);
byId("batch-options").addEventListener("change", updateBatchSelection);
byId("batch-select-all").addEventListener("click", () => {
  const inputs = batchInputs();
  const limit = Math.min(inputs.length, batchRaidCapacity());
  let count = inputs.filter((input) => input.checked).length;
  if (count >= limit) {
    for (const input of inputs) input.checked = false;
  } else {
    for (const input of inputs) {
      if (count >= limit) break;
      if (input.checked) continue;
      input.checked = true;
      count += 1;
    }
  }
  updateBatchSelection();
});
byId("close-batch").addEventListener("click", () => batchDialog.close());
batchDialog.addEventListener("close", () => { batchContext = null; });

byId("batch-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!batchContext) return;
  resetAtBoundary();
  const raidName = selectedBatchRaid();
  const selected = batchInputs().filter((input) => input.checked);
  const entries = selected.map((input) => {
    const ref = { ...batchContext, ...input.dataset, raid: raidName };
    return { ref, target: records(ref), item: batchJinquan.get(input) };
  });
  const overLimit = selected.length > batchRaidCapacity();
  if (Tracker.isJinquanRaid(raidName) && (overLimit || entries.some(({ target, item }) =>
    !item || !raidCanRecord(target.account, target.character, target.raid) ||
    item.snapshot !== jinquanSnapshot(target.character, target.raid) ||
    (item.choice.value && !Tracker.canAddJinquan(target.character, item.choice.value))
  ))) {
    renderBatchOptions();
    byId("batch-jinquan-error").hidden = false;
    return;
  }
  if (overLimit) {
    updateBatchSelection();
    return;
  }
  const changes = [];
  for (const { ref, target, item } of entries) {
    if (raidName && target.raid) {
      const clearId = Tracker.recordRaidClear(target.server, target.account, target.character, target.raid, item?.choice.value);
      if (clearId) changes.push({ ref, clearId });
    } else if (!raidName && target.character && !target.character.staminaDone) {
      changes.push(applyRecordChange(ref, target.character, { staminaDone: true }));
    }
  }
  batchDialog.close();
  if (!changes.length) {
    render();
    showToast("所选角色的进度已经更新");
    return;
  }
  recordCompletion(changes, "已记录 " + changes.length + " 个角色的" + (raidName ? "副本" : "体力"));
});

function backupText() {
  resetAtBoundary();
  return JSON.stringify(Tracker.formatBackup(state));
}

function recoveryPlan(point, preference) {
  const clock = new Date();
  const ids = Object.keys(point.before.servers);
  const align = (value) => scopedSnapshot(Tracker.ensureDailyReset(value, clock).state, ids);
  const current = align(state);
  const { data, conflicts } = window.JingheSyncMerge.merge(align(point.after), align(point.before), current, preference);
  const next = { ...state, servers: { ...state.servers, ...data.servers } };
  return { next, conflicts };
}

function openRecoveryPoint(point) {
  if (recoveryWriting) return;
  resetAtBoundary();
  const base = Tracker.snapshotApp(state);
  const { next, conflicts } = recoveryPlan(point, "remote");
  const message = byId("recovery-message");
  if (!conflicts.length && !changedServers(base, Tracker.snapshotApp(next)).length) {
    message.textContent = "当前记录已包含这次恢复结果。";
    return;
  }
  const options = { confirmLabel: "确认回退" };
  let description = "回退「" + point.label + "」造成的变更。";
  if (conflicts.length) {
    description += "其中 " + conflicts.length + " 项后来又有修改。";
    options.choiceLabel = "重叠项如何处理";
    options.choices = [["remote", "保留后来修改的值"], ["local", "采用恢复点的值"]];
  }
  openAction("确认回退", description, options, async (_name, preference) => {
    resetAtBoundary();
    try {
      if (state.dailyDate !== base.dailyDate || changedServers(base, Tracker.snapshotApp(state)).length) {
        throw new Error("记录刚刚更新，请重新选择恢复点。");
      }
      const planned = recoveryPlan(point, preference === "local" ? "local" : "remote");
      if (!changedServers(base, Tracker.snapshotApp(planned.next)).length) {
        message.textContent = "没有需要回退的记录。";
        return;
      }
      if (!await saveRestorable("回退恢复点", planned.next)) throw new Error("浏览器保存失败，请重试。");
      render();
      await renderRecoveryPoints();
      message.textContent = "已回退所选恢复点。";
      showToast("已回退所选恢复点");
    } catch (error) {
      message.textContent = error.message;
    }
  });
}

const recoveryTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short",
});

async function renderRecoveryPoints() {
  const list = byId("recovery-list");
  const message = byId("recovery-message");
  message.textContent = "正在读取恢复点…";
  list.replaceChildren();
  try {
    const points = await window.JingheRecovery.list();
    if (!recoveryDialog.open) return;
    message.textContent = points.length ? "" : "这里还没有恢复点。";
    list.replaceChildren(...points.reverse().map((point) => {
      const names = Object.keys(point.before.servers).map((id) => Tracker.getServerDef(id).label);
      const meta = make("small", "", names.join("、") + " · " + recoveryTime.format(point.createdAt));
      const control = button("回退", "button button--secondary");
      control.setAttribute("aria-label", "回退" + point.label);
      control.addEventListener("click", () => openRecoveryPoint(point));
      return make("div", "recovery-item", make("div", "", make("strong", "", point.label), meta), control);
    }));
  } catch {
    message.textContent = "当前浏览器无法读取恢复点。";
  }
}

byId("open-recovery").addEventListener("click", () => {
  closeMenus();
  byId("open-more").focus({ preventScroll: true });
  recoveryDialog.showModal();
  void renderRecoveryPoints();
});
byId("close-recovery").addEventListener("click", () => recoveryDialog.close());

function backupMessage(message) {
  const element = byId("backup-message");
  element.hidden = !message;
  element.textContent = message;
}

byId("open-backup").addEventListener("click", () => {
  closeMenus();
  byId("open-more").focus({ preventScroll: true });
  backupMessage("");
  backupDialog.showModal();
});
byId("close-backup").addEventListener("click", () => backupDialog.close());
function downloadBackup() {
  const blob = new Blob([backupText()], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = make("a", "");
  link.href = url;
  link.download = "晶核助手-" + Tracker.dailyCycleKey(new Date()) + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId("download-backup").addEventListener("click", () => {
  downloadBackup();
  backupMessage("备份文件已生成");
});
byId("sync-backup-local").addEventListener("click", downloadBackup);
byId("copy-backup").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(backupText());
    backupMessage("备份已复制");
  } catch {
    backupMessage("当前浏览器无法自动复制，请使用「下载备份」。");
  }
});
byId("backup-file").addEventListener("change", async (event) => {
  const input = event.target;
  const [file] = input.files;
  if (!file) return;
  try {
    if (file.size > Tracker.BACKUP_LIMIT * 4) throw new Error("备份文件过大");
    backupInput.value = await file.text();
    backupMessage("已读取 " + file.name + "，请选择合并或覆盖。");
  } catch (error) {
    backupMessage("读取失败：" + error.message);
  } finally {
    input.value = "";
  }
});

function alignBackupDate(backup) {
  const incoming = backup.mode === "legacy-season" ? Tracker.createAppState() : backup.app;
  if (backup.mode === "legacy-season") {
    incoming.servers.season = backup.server;
    incoming.dailyDate = backup.dailyDate;
    incoming.dailyResetHour = backup.dailyResetHour;
  }
  const { state: aligned } = Tracker.ensureDailyReset(incoming, new Date());
  return {
    ...backup,
    app: aligned,
    server: aligned.servers.season,
    dailyDate: aligned.dailyDate,
    dailyResetHour: aligned.dailyResetHour,
  };
}

function importBackup(replace) {
  let backup;
  try {
    backup = alignBackupDate(Tracker.parseBackupText(backupInput.value.replace(/^\uFEFF/, "")));
  } catch (error) {
    backupMessage(error.message);
    return;
  }
  const scope = backup.mode === "legacy-season" ? "赛季服" : "两个服";
  const details = scope + "备份中有 " + backup.accountCount + " 个账号、" + backup.zoneCount + " 个区服、" + backup.characterCount + " 个角色。";
  const message = details + (replace ? "当前对应数据会被替换。" : "保留已有进度，补充缺少的账号、区服和角色。");
  openAction(replace ? "覆盖导入" : "合并导入", message, {
    confirmLabel: "确认导入", danger: replace,
  }, async () => {
    resetAtBoundary();
    const activeServer = state.activeServer;
    try {
      const result = replace ? null : Tracker.mergeBackup(state, backup);
      const imported = replace ? Tracker.replaceBackup(state, backup) : result.app;
      imported.activeServer = activeServer;
      const saved = await saveRestorable(replace ? "覆盖导入备份" : "合并导入备份", imported, replace);
      if (!saved) throw new Error("浏览器保存失败，请重试。");
      changeFilter("all");
      render();
      backupInput.value = "";
      const summary = result
        ? "新增 " + result.addedAccounts + " 个账号、" + result.addedZones + " 个区服、" + result.addedCharacters + " 个角色"
        : "备份已导入";
      backupMessage(summary);
    } catch (error) {
      backupMessage(error.message);
    }
  });
}

byId("replace-backup").addEventListener("click", () => importBackup(true));
byId("merge-backup").addEventListener("click", () => importBackup(false));

window.addEventListener("storage", (event) => {
  if (event.storageArea !== localStorage) return;
  if (event.key === FONT_KEY || event.key === null) restoreFontPreset();
  if (event.key !== STORAGE_KEY || event.newValue === null) return;
  const activeServer = state.activeServer;
  storageNotice = "已保存到此浏览器";
  state = readState();
  state.activeServer = activeServer;
  resetAtBoundary(false);
  render();
  deviceSync?.localChanged();
});
function hasAnyAnthem(server) {
  return server.accounts.some((account) => account.zones.some((zone) => (
    Boolean(zone.grandAnthemExpiresAt) || zone.characters.some((character) => Boolean(character.smallAnthemExpiresAt))
  )));
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    if (!resetAtBoundary() && hasAnyAnthem(currentServer()) && !document.querySelector("dialog[open]")) {
      renderAccounts();
    }
    updateDay();
  }
});
window.addEventListener("focus", updateDay);
setInterval(updateDay, 30000);

restoreFontPreset();
resetAtBoundary();
if (needsMigration) saveState();
render();

deviceSync = window.JingheSync.mount({
  getSnapshot() {
    if (storageReadError) return null;
    const { dailyDate, dailyResetHour, servers } = Tracker.snapshotApp(state);
    return { dailyDate, dailyResetHour, servers };
  },
  applySnapshot(data) {
    const previous = state;
    state = Tracker.ensureDailyReset({ ...data, activeServer: previous.activeServer }, new Date()).state;
    if (!saveState(false)) {
      state = previous;
      return false;
    }
    render();
    return true;
  },
});

byId("role-sort")?.addEventListener("change", (event) => {
  const next = event.target.value;
  if (!["default", "power", "resistance", "level", "pending"].includes(next)) return;
  preferences[state.activeServer].sort = next;
  savePreferences();
  renderAccounts();
});

byId("toggle-archived")?.addEventListener("click", () => {
  const prefs = preferences[state.activeServer];
  prefs.showArchived = !prefs.showArchived;
  savePreferences();
  renderAccounts();
});

window.JingheApp = {
  getState: () => state,
  currentServer,
  currentTool,
  records,
  editRecord,
  saveRestorable,
  resetAtBoundary,
  render,
  renderOverview,
  renderRecoveryPoints,
  showToast,
  openRaidRestore: () => {
    byId("restore-raids").click();
    syncQuickNav();
  },
  syncQuickNav,
  getSync: () => deviceSync,
  getMarket: () => market,
  closeMenus,
};

window.JingheRosterImport.mount({
  tracker: Tracker,
  getServer: currentServer,
  refreshDay: resetAtBoundary,
  async commit(server) {
    const saved = await saveRestorable("截图或名单导入", {
      ...state,
      servers: { ...state.servers, [server.serverId]: server },
    });
    if (!saved) return false;
    changeFilter("all");
    render();
    return true;
  },
  notice: showToast,
});
