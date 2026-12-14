(function () {
  "use strict";

  const THEME_KEY = "jinghe-assistant-theme-v1";
  const DISMISS_RESET_KEY = "jinghe-assistant-dismiss-reset-v1";
  const THEMES = ["auto", "light", "dark"];
  const THEME_LABELS = { auto: "自动", light: "浅色", dark: "深色" };
  const byId = (id) => document.getElementById(id);
  const Tracker = window.Tracker;

  function app() {
    return window.JingheApp;
  }

  function make(tag, className, ...children) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    el.append(...children);
    return el;
  }

  // 1. 深色模式切换
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  let currentTheme = "auto";

  function readTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      return THEMES.includes(saved) ? saved : "auto";
    } catch {
      return "auto";
    }
  }

  function applyTheme(theme) {
    currentTheme = THEMES.includes(theme) ? theme : "auto";
    if (currentTheme === "auto") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = currentTheme;
    }
    const isDark = currentTheme === "dark" || (currentTheme === "auto" && darkQuery.matches);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isDark ? "#15121c" : "#fcf8f4");
    const btn = byId("theme-toggle");
    if (btn) {
      btn.textContent = THEME_LABELS[currentTheme];
      btn.setAttribute("aria-label", "当前主题：" + THEME_LABELS[currentTheme] + "，点击切换");
    }
  }

  currentTheme = readTheme();
  applyTheme(currentTheme);
  darkQuery.addEventListener("change", () => {
    if (currentTheme === "auto") applyTheme("auto");
  });
  byId("theme-toggle")?.addEventListener("click", () => {
    const next = THEMES[(THEMES.indexOf(currentTheme) + 1) % THEMES.length];
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Theme still applies in the current session.
    }
    applyTheme(next);
  });

  // 2. PWA Service Worker 注册
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  // 3. 日切 / 周切倒计时与恢复提醒
  function formatDuration(ms) {
    const totalMinutes = Math.max(0, Math.floor(ms / 60000));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return days + "天" + hours + "时";
    if (hours > 0) return hours + "时" + minutes + "分";
    return Math.max(1, minutes) + "分";
  }

  function serverNeedsRaidRestore(server) {
    if (!server) return false;
    for (const account of server.accounts || []) {
      if (account.raidQuota?.total && account.raidQuota.total.remaining < account.raidQuota.total.maxAttempts) {
        return true;
      }
      for (const quota of account.raidQuota?.raids || []) {
        if (quota.remaining < quota.maxAttempts) return true;
      }
      for (const zone of account.zones || []) {
        for (const character of zone.characters || []) {
          if (Tracker.isCharacterArchived(character)) continue;
          const cq = Tracker.getCharacterRaidQuota(character);
          if (cq && cq.remaining < cq.maxAttempts) return true;
          for (const raid of character.raids || []) {
            if (Tracker.isRaidIgnored(character, raid.name)) continue;
            if (raid.remaining < Tracker.raidLimit(server, raid)) return true;
          }
        }
      }
    }
    return false;
  }

  function refreshOverview() {
    const api = app();
    if (!api) return;
    const server = api.currentServer();
    const now = new Date();
    const schedule = Tracker.getResetSchedule(server.serverId, now);
    const countdown = byId("cycle-countdown");
    const mobileCountdown = byId("mobile-countdown");
    if (countdown || mobileCountdown) {
      const dailyLeft = formatDuration(schedule.nextDailyAt - now.getTime());
      const raidLeft = Number.isFinite(schedule.nextRaidResetAt)
        ? formatDuration(schedule.nextRaidResetAt - now.getTime())
        : "";
      const countdownText = "距下次日切 " + dailyLeft +
        (raidLeft ? " · 距" + schedule.raidResetLabel + " " + raidLeft : "");
      if (countdown) countdown.textContent = countdownText;
      if (mobileCountdown) mobileCountdown.textContent = countdownText;
    }
    const reminder = byId("cycle-reminder");
    if (!reminder) return;
    const cycleKey = server.serverId + ":" + schedule.latestRaidResetAt;
    let dismissed = "";
    try {
      dismissed = localStorage.getItem(DISMISS_RESET_KEY) || "";
    } catch {
      dismissed = "";
    }
    const needReset = schedule.latestRaidResetAt > 0 &&
      (!server.lastRaidCycleResetAt || server.lastRaidCycleResetAt < schedule.latestRaidResetAt) &&
      dismissed !== cycleKey &&
      serverNeedsRaidRestore(server);
    reminder.hidden = !needReset;
    if (needReset) {
      reminder.dataset.cycleKey = cycleKey;
      byId("cycle-reminder-text").textContent = "已过" + schedule.raidResetLabel + "节点，部分角色副本次数尚未补满。";
    }
  }

  byId("cycle-reminder-restore")?.addEventListener("click", () => app()?.openRaidRestore());
  byId("cycle-reminder-dismiss")?.addEventListener("click", () => {
    const reminder = byId("cycle-reminder");
    if (!reminder) return;
    try {
      if (reminder.dataset.cycleKey) localStorage.setItem(DISMISS_RESET_KEY, reminder.dataset.cycleKey);
    } catch {
      // Ignore storage failures.
    }
    reminder.hidden = true;
  });

  window.setInterval(() => {
    if (!document.hidden) refreshOverview();
  }, 30000);

  // 4. 角色资料编辑（职业 / 标签 / 备注 / 归档 / 忽略团本）
  const charDialog = byId("character-edit-dialog");
  let charEditRef = null;

  function parseTagsInput(raw) {
    const seen = new Set();
    const tags = [];
    for (const part of String(raw || "").split(/[,，、\s]+/)) {
      const text = part.trim().slice(0, 16);
      const key = text.toLocaleLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      tags.push(text);
      if (tags.length >= 5) break;
    }
    return tags;
  }

  function syncTagPresetButtons() {
    const current = new Set(parseTagsInput(byId("char-edit-tags")?.value).map((t) => t.toLocaleLowerCase()));
    for (const btn of document.querySelectorAll("#char-edit-tag-presets .tag-preset")) {
      btn.setAttribute("aria-pressed", String(current.has(btn.dataset.tag.toLocaleLowerCase())));
    }
  }

  byId("char-edit-tags")?.addEventListener("input", syncTagPresetButtons);
  byId("char-edit-tag-presets")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-tag]");
    if (!btn) return;
    const tag = btn.dataset.tag;
    const tags = parseTagsInput(byId("char-edit-tags").value);
    const idx = tags.findIndex((item) => item.toLocaleLowerCase() === tag.toLocaleLowerCase());
    if (idx >= 0) tags.splice(idx, 1);
    else if (tags.length < 5) tags.push(tag);
    else app()?.showToast("最多添加 5 个标签");
    byId("char-edit-tags").value = tags.join(", ");
    syncTagPresetButtons();
  });

  function openCharacterEdit(ref) {
    const api = app();
    if (!api || !charDialog) return;
    const entry = api.records(ref);
    if (!entry.character) return;
    charEditRef = ref;
    const ch = entry.character;
    byId("char-edit-title").textContent = "编辑角色「" + ch.name + "」";
    byId("char-edit-name").value = ch.name || "";
    byId("char-edit-job").value = ch.job || "";
    byId("char-edit-level").value = ch.level ? String(ch.level) : "";
    byId("char-edit-power").value = ch.power || "";
    byId("char-edit-tags").value = Array.isArray(ch.tags) ? ch.tags.join(", ") : "";
    byId("char-edit-note").value = ch.note || "";
    byId("char-edit-archived").checked = Tracker.isCharacterArchived(ch);
    byId("char-edit-error").hidden = true;
    syncTagPresetButtons();

    const ignoredSet = new Set((ch.ignoredRaids || []).map((n) => n.trim().toLocaleLowerCase()));
    const ignoredContainer = byId("char-edit-ignored-raids");
    const activeRaids = entry.server.activeRaids || [];
    byId("char-edit-ignored-section").hidden = !activeRaids.length;
    ignoredContainer.replaceChildren(...activeRaids.map((raidName) => {
      const input = make("input", "");
      input.type = "checkbox";
      input.value = raidName;
      input.checked = ignoredSet.has(raidName.trim().toLocaleLowerCase());
      return make("label", "ignored-raid-option", input, make("span", "", raidName));
    }));
    charDialog.showModal();
  }

  byId("close-char-edit")?.addEventListener("click", () => charDialog.close());
  charDialog?.addEventListener("close", () => { charEditRef = null; });
  byId("character-edit-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const api = app();
    if (!api || !charEditRef) return;
    const errorEl = byId("char-edit-error");
    const name = byId("char-edit-name").value.trim();
    const job = byId("char-edit-job").value.trim().slice(0, 20);
    const levelRaw = byId("char-edit-level").value.trim();
    const powerRaw = byId("char-edit-power").value.trim();
    const tags = parseTagsInput(byId("char-edit-tags").value);
    const note = byId("char-edit-note").value.trim().slice(0, 80);
    const archived = byId("char-edit-archived").checked;
    const ignoredRaids = Array.from(byId("char-edit-ignored-raids").querySelectorAll("input:checked"))
      .map((input) => input.value);

    if (!name || name.length > 40) {
      errorEl.textContent = "请输入 1 到 40 字的角色名称。";
      errorEl.hidden = false;
      return;
    }
    const profileInput = {};
    if (levelRaw) profileInput.level = levelRaw;
    if (powerRaw) profileInput.power = powerRaw;
    const profile = Tracker.normalizeCharacterProfile(profileInput);
    if (levelRaw && profile.level === undefined) {
      errorEl.textContent = "等级须为大于等于 1 的整数。";
      errorEl.hidden = false;
      return;
    }
    if (powerRaw && profile.power === undefined) {
      errorEl.textContent = "战力格式无效，可填数字或带万、亿单位（例如 23.5万）。";
      errorEl.hidden = false;
      return;
    }

    api.editRecord(() => {
      const { character } = api.records(charEditRef);
      if (!character) return;
      character.name = name;
      if (profile.level !== undefined) character.level = profile.level;
      else delete character.level;
      if (profile.power !== undefined) character.power = profile.power;
      else delete character.power;
      if (job) character.job = job;
      else delete character.job;
      if (tags.length) character.tags = tags;
      else delete character.tags;
      if (note) character.note = note;
      else delete character.note;
      if (archived) character.archived = true;
      else delete character.archived;
      if (ignoredRaids.length) character.ignoredRaids = ignoredRaids;
      else delete character.ignoredRaids;
    }, "角色资料已更新");
    charDialog.close();
  });

  // 5. 行情换算器与历史走势图（不展示大区/区服名）
  const marketToolsDialog = byId("market-tools-dialog");
  let marketChartDays = 7;
  let marketFeePercent = 0;

  function activePerYuan() {
    const api = app();
    const serverId = api?.currentServer()?.serverId || "regular";
    return api?.getMarket()?.getLatestSnapshot(serverId)?.quotes?.[0]?.perYuan || 0;
  }

  function updateMarketCalcNet() {
    const rmb = Number(byId("market-calc-rmb").value);
    const netEl = byId("market-calc-net");
    if (!Number.isFinite(rmb) || rmb <= 0) {
      netEl.textContent = "";
      return;
    }
    const net = rmb * (1 - marketFeePercent / 100);
    netEl.textContent = marketFeePercent > 0 ? "扣费后约 " + net.toFixed(2) + " 元" : "实收 " + net.toFixed(2) + " 元";
  }

  function syncMarketPresetState() {
    const presets = byId("market-calc-presets");
    if (!presets) return;
    const raw = (byId("market-calc-coins")?.value || "").trim();
    const numeric = Number(raw);
    for (const btn of presets.querySelectorAll("button[data-coins]")) {
      const active = raw !== "" && Number.isFinite(numeric) && numeric === Number(btn.dataset.coins);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  function syncCoinsToRmb() {
    const rate = activePerYuan();
    const coins = Number(byId("market-calc-coins").value);
    syncMarketPresetState();
    if (!(rate > 0) || !Number.isFinite(coins) || coins < 0) {
      byId("market-calc-rmb").value = "";
      updateMarketCalcNet();
      return;
    }
    byId("market-calc-rmb").value = (coins / rate).toFixed(2);
    updateMarketCalcNet();
  }

  function syncRmbToCoins() {
    const rate = activePerYuan();
    const rmb = Number(byId("market-calc-rmb").value);
    if (!(rate > 0) || !Number.isFinite(rmb) || rmb < 0) {
      byId("market-calc-coins").value = "";
      syncMarketPresetState();
      updateMarketCalcNet();
      return;
    }
    byId("market-calc-coins").value = (rmb * rate).toFixed(2);
    syncMarketPresetState();
    updateMarketCalcNet();
  }

  function renderMarketChart(points, currency) {
    const wrap = byId("market-chart-wrap");
    const stats = byId("market-chart-stats");
    const validPoints = (Array.isArray(points) ? points : [])
      .filter((p) => p && Number.isFinite(Number(p.perYuan)) && Number(p.perYuan) > 0)
      .map((p) => ({ date: String(p.date || ""), perYuan: Number(p.perYuan) }));
    if (!validPoints.length) {
      stats.textContent = "暂无足够的历史记录，每次获取当日报价后会自动记录。";
      wrap.replaceChildren(make("p", "dialog-message", "暂无走势数据。"));
      return;
    }
    const values = validPoints.map((p) => p.perYuan);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    stats.textContent = "共 " + validPoints.length + " 天 · 1元约 " +
      min.toFixed(2) + " ~ " + max.toFixed(2) + " 万" + currency + "（均值 " + avg.toFixed(2) + "）";

    const width = 420;
    const height = 148;
    const padLeft = 48;
    const padRight = 14;
    const padTop = 18;
    const padBottom = 18;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const midY = padTop + plotH / 2;
    const isFlat = validPoints.length === 1 || Math.abs(max - min) < 1e-9;
    const spanY = isFlat ? 1 : max - min;
    const coords = validPoints.map((point, index) => {
      const x = validPoints.length === 1 ? padLeft + plotW / 2 : padLeft + (index / (validPoints.length - 1)) * plotW;
      const y = isFlat ? midY : height - padBottom - ((point.perYuan - min) / spanY) * plotH;
      return [x, y, point];
    });

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("class", "market-chart-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", currency + "历史报价折线图");

    const addGuide = (yPos, labelText) => {
      const grid = document.createElementNS(svgNS, "line");
      grid.setAttribute("class", "market-chart-grid");
      grid.setAttribute("x1", String(padLeft));
      grid.setAttribute("y1", yPos.toFixed(1));
      grid.setAttribute("x2", String(width - padRight));
      grid.setAttribute("y2", yPos.toFixed(1));
      svg.append(grid);

      const label = document.createElementNS(svgNS, "text");
      label.setAttribute("class", "market-chart-axis-label");
      label.setAttribute("x", String(padLeft - 6));
      label.setAttribute("y", (yPos + 3.5).toFixed(1));
      label.setAttribute("text-anchor", "end");
      label.textContent = labelText;
      svg.append(label);
    };

    if (isFlat) {
      addGuide(midY, max.toFixed(2));
    } else {
      addGuide(padTop, max.toFixed(2));
      addGuide(height - padBottom, min.toFixed(2));
    }

    if (coords.length >= 2) {
      const linePoints = coords.map(([x, y]) => x.toFixed(1) + "," + y.toFixed(1)).join(" ");
      const areaPoints = [
        coords[0][0].toFixed(1) + "," + (height - padBottom),
        ...coords.map(([x, y]) => x.toFixed(1) + "," + y.toFixed(1)),
        coords[coords.length - 1][0].toFixed(1) + "," + (height - padBottom),
      ].join(" ");

      const poly = document.createElementNS(svgNS, "polygon");
      poly.setAttribute("points", areaPoints);
      poly.setAttribute("fill", "var(--accent-soft)");
      svg.append(poly);

      const line = document.createElementNS(svgNS, "polyline");
      line.setAttribute("points", linePoints);
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", "var(--accent)");
      line.setAttribute("stroke-width", "2.5");
      line.setAttribute("stroke-linecap", "round");
      line.setAttribute("stroke-linejoin", "round");
      svg.append(line);
    }

    const formatPoint = (pt) => pt.date + "：1元 = " + pt.perYuan.toFixed(4) + " 万" + currency;
    const pointDetail = make(
      "p",
      "market-chart-point",
      coords.length === 1 ? formatPoint(coords[0][2]) : "悬停或点击节点查看当日比例"
    );

    for (const [x, y, pt] of coords) {
      const dot = document.createElementNS(svgNS, "circle");
      dot.setAttribute("cx", x.toFixed(1));
      dot.setAttribute("cy", y.toFixed(1));
      dot.setAttribute("r", "3.5");
      dot.setAttribute("fill", "var(--accent-deep)");
      svg.append(dot);

      const hit = document.createElementNS(svgNS, "circle");
      hit.setAttribute("class", "market-chart-hit");
      hit.setAttribute("cx", x.toFixed(1));
      hit.setAttribute("cy", y.toFixed(1));
      hit.setAttribute("r", "10");
      hit.setAttribute("tabindex", "0");
      hit.setAttribute("role", "button");
      hit.setAttribute("aria-label", formatPoint(pt));
      const title = document.createElementNS(svgNS, "title");
      title.textContent = pt.date + "：1元=" + pt.perYuan.toFixed(4) + "万" + currency;
      hit.append(title);
      const showDetail = () => {
        pointDetail.textContent = formatPoint(pt);
      };
      hit.addEventListener("mouseenter", showDetail);
      hit.addEventListener("focus", showDetail);
      hit.addEventListener("click", showDetail);
      hit.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          showDetail();
        }
      });
      svg.append(hit);
    }

    const axis = validPoints.length === 1
      ? make("div", "stats-bar-head", make("small", "", validPoints[0].date))
      : make("div", "stats-bar-head",
        make("small", "", validPoints[0].date),
        make("small", "", validPoints[validPoints.length - 1].date)
      );
    if (validPoints.length === 1) axis.style.justifyContent = "center";
    wrap.replaceChildren(svg, axis, pointDetail);
  }

  async function loadMarketHistory() {
    const serverId = app()?.currentServer()?.serverId || "regular";
    const stats = byId("market-chart-stats");
    stats.textContent = "正在加载历史走势…";
    try {
      const response = await fetch("/api/market/history?server=" + serverId + "&days=" + marketChartDays, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error("History failed");
      const data = await response.json();
      renderMarketChart(data.points || [], data.currency || "货币");
    } catch {
      stats.textContent = "暂时无法加载历史走势。";
      byId("market-chart-wrap").replaceChildren();
    }
  }

  byId("open-market-tools")?.addEventListener("click", () => {
    const serverId = app()?.currentServer()?.serverId || "regular";
    const currency = serverId === "season" ? "金币" : "铸纹币";
    byId("market-calc-coins-label").textContent = currency + "数量（万个）";
    const rate = activePerYuan();
    byId("market-tools-rate-note").textContent = rate > 0
      ? "当前参考比例：1元 = " + rate.toFixed(4) + " 万" + currency
      : "当前尚未获取今日有效报价，可先在币价弹窗中刷新报价。";
    if (!byId("market-calc-coins").value && rate > 0) byId("market-calc-coins").value = "100";
    syncCoinsToRmb();
    marketToolsDialog.showModal();
    void loadMarketHistory();
  });
  byId("close-market-tools")?.addEventListener("click", () => marketToolsDialog.close());
  byId("market-calc-coins")?.addEventListener("input", syncCoinsToRmb);
  byId("market-calc-rmb")?.addEventListener("input", syncRmbToCoins);
  byId("market-calc-presets")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-coins]");
    if (!btn) return;
    const coinsInput = byId("market-calc-coins");
    if (!coinsInput) return;
    coinsInput.value = btn.dataset.coins || "";
    syncCoinsToRmb();
  });
  byId("market-fee-tabs")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-fee]");
    if (!btn) return;
    marketFeePercent = Number(btn.dataset.fee) || 0;
    for (const tab of byId("market-fee-tabs").children) {
      tab.setAttribute("aria-pressed", String(tab === btn));
    }
    updateMarketCalcNet();
  });
  byId("market-chart-range")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-days]");
    if (!btn) return;
    marketChartDays = Number(btn.dataset.days) || 7;
    for (const tab of byId("market-chart-range").children) {
      tab.setAttribute("aria-pressed", String(tab === btn));
    }
    void loadMarketHistory();
  });

  // 6. 战绩统计弹窗
  const statsDialog = byId("stats-dialog");
  let statsDays = 1;

  function buildTodayStats(server, todayDate) {
    let staminaDone = 0;
    let raidClears = 0;
    const byRaid = {};
    for (const account of server.accounts || []) {
      for (const zone of account.zones || []) {
        for (const character of zone.characters || []) {
          if (character.staminaDone) staminaDone += 1;
          for (const raid of character.raids || []) {
            const count = Tracker.getRaidClears(raid).length;
            if (!count) continue;
            raidClears += count;
            byRaid[raid.name] = (byRaid[raid.name] || 0) + count;
          }
        }
      }
    }
    return { date: todayDate, staminaDone, raidClears, byRaid };
  }

  function renderStatsDialog() {
    const api = app();
    if (!api) return;
    const state = api.getState();
    const server = api.currentServer();
    const todayDate = state.dailyDate || Tracker.dailyCycleKey(new Date());
    const todayEntry = buildTodayStats(server, todayDate);
    const cutoff = new Date(Date.parse(todayDate + "T00:00:00Z") - (statsDays - 1) * 86_400_000).toISOString().slice(0, 10);

    const entries = new Map();
    for (const item of server.activityLog || []) {
      if (item.date >= cutoff && item.date <= todayDate) entries.set(item.date, item);
    }
    if (todayEntry.staminaDone > 0 || todayEntry.raidClears > 0 || statsDays === 1) {
      entries.set(todayDate, todayEntry);
    }

    const list = Array.from(entries.values()).sort((a, b) => a.date.localeCompare(b.date));
    let totalStamina = 0;
    let totalClears = 0;
    const byRaid = new Map();
    for (const day of list) {
      totalStamina += day.staminaDone;
      totalClears += day.raidClears;
      for (const [name, count] of Object.entries(day.byRaid || {})) {
        byRaid.set(name, (byRaid.get(name) || 0) + count);
      }
    }
    const activeDays = list.filter((d) => d.staminaDone > 0 || d.raidClears > 0).length;
    const avgClears = activeDays ? (totalClears / activeDays).toFixed(1) : "0";

    byId("stats-cards").replaceChildren(
      make("div", "stat-card", make("small", "", "完成体力（角色次）"), make("strong", "", String(totalStamina))),
      make("div", "stat-card", make("small", "", "团本通关（次）"), make("strong", "", String(totalClears))),
      make("div", "stat-card", make("small", "", "活跃记录天数"), make("strong", "", activeDays + " 天")),
      make("div", "stat-card", make("small", "", "日均通关"), make("strong", "", avgClears + " 次"))
    );

    const raidEntries = Array.from(byRaid.entries()).sort((a, b) => b[1] - a[1]);
    const maxRaidCount = raidEntries.length ? raidEntries[0][1] : 1;
    byId("stats-raid-bars").replaceChildren(...(raidEntries.length ? raidEntries.map(([name, count]) => {
      const fill = make("div", "stats-bar-fill");
      fill.style.width = Math.round((count / maxRaidCount) * 100) + "%";
      return make("div", "stats-bar-row",
        make("div", "stats-bar-head", make("span", "", name), make("strong", "", count + " 次")),
        make("div", "stats-bar-track", fill)
      );
    }) : [make("p", "dialog-message", "所选范围内暂无通关统计。")]));

    const dailyChart = byId("stats-daily-chart");
    const recent = list.slice(-14);
    const hasDailyActivity = recent.some((d) => (d.raidClears + d.staminaDone) > 0);
    dailyChart.classList.toggle("is-empty", !hasDailyActivity);
    if (!hasDailyActivity) {
      dailyChart.replaceChildren(make("p", "dialog-message", "暂无每日记录。"));
    } else {
      const peak = Math.max(1, ...recent.map((d) => d.raidClears + d.staminaDone));
      dailyChart.replaceChildren(...recent.map((day) => {
        const total = day.raidClears + day.staminaDone;
        const bar = make("div", "stats-day-bar");
        if (total <= 0) {
          bar.classList.add("is-zero");
        } else {
          bar.style.height = Math.max(8, Math.round((total / peak) * 100)) + "%";
        }
        bar.title = day.date + "：体力 " + day.staminaDone + "，通关 " + day.raidClears;
        return make("div", "stats-day-col", bar, make("small", "", day.date.slice(8)));
      }));
    }
  }

  function openStatsDialog() {
    app()?.closeMenus();
    renderStatsDialog();
    statsDialog.showModal();
    app()?.syncQuickNav?.();
  }

  byId("open-stats")?.addEventListener("click", openStatsDialog);
  byId("close-stats")?.addEventListener("click", () => { statsDialog.close(); app()?.syncQuickNav?.(); });
  byId("stats-range-tabs")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-stats-days]");
    if (!btn) return;
    statsDays = Number(btn.dataset.statsDays) || 1;
    for (const tab of byId("stats-range-tabs").children) {
      tab.setAttribute("aria-pressed", String(tab === btn));
    }
    renderStatsDialog();
  });

  // 7. 自定义日常 / 周常清单
  const customTaskDialog = byId("custom-task-dialog");

  function taskTargets(server, scope) {
    if (scope === "account") {
      return (server.accounts || []).map((account) => ({ id: account.id, label: account.name }));
    }
    const items = [];
    for (const account of server.accounts || []) {
      for (const zone of account.zones || []) {
        for (const character of zone.characters || []) {
          if (Tracker.isCharacterArchived(character)) continue;
          items.push({ id: character.id, label: character.name, sub: account.name + " · " + zone.name });
        }
      }
    }
    return items;
  }

  function tasksSummaryText(server) {
    const tasks = server?.customTasks || [];
    if (!tasks.length) return "可添加深渊/周常等";
    let total = 0;
    let done = 0;
    for (const task of tasks) {
      const targets = taskTargets(server, task.scope);
      total += targets.length;
      for (const target of targets) {
        if (task.done?.[target.id]) done += 1;
      }
    }
    return total ? "已完成 " + done + " / " + total : tasks.length + " 项清单";
  }

  function renderTasksPanel() {
    const api = app();
    const panel = byId("custom-tasks-panel");
    if (!api || !panel) return;
    const server = api.currentServer();
    const tasks = server.customTasks || [];
    const addBtn = make("button", "button button--primary", "+ 添加清单项");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => {
      byId("task-edit-name").value = "";
      customTaskDialog.showModal();
      byId("task-edit-name").focus();
    });

    const head = make("div", "custom-tasks-head",
      make("div", "section-title",
        make("h2", "", "日常 / 周常清单"),
        make("p", "", "支持自定义按账号或按角色勾选，每日 06:00 或每周一 06:00 自动重置。")
      ),
      addBtn
    );

    if (!tasks.length) {
      panel.replaceChildren(head, make("div", "empty-state",
        make("strong", "empty-title", "还没有自定义清单"),
        make("p", "", "点击上方「+ 添加清单项」记录深渊暗狱、虚空试界、周常商店等项目。")
      ));
      return;
    }

    const cards = tasks.map((task) => {
      const targets = taskTargets(server, task.scope);
      const doneCount = targets.filter((t) => task.done?.[t.id]).length;
      const removeBtn = make("button", "button button--quiet", "删除");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", () => {
        api.editRecord(() => {
          const current = api.currentServer();
          current.customTasks = (current.customTasks || []).filter((entry) => entry.id !== task.id);
        }, "已移除清单项「" + task.name + "」");
      });

      const title = make("div", "custom-task-title",
        make("strong", "", task.name),
        make("span", "character-badge character-badge--job", task.cycle === "weekly" ? "每周一重置" : "每日重置"),
        make("span", "character-badge", task.scope === "account" ? "按账号" : "按角色"),
        make("small", "", doneCount + " / " + targets.length)
      );

      const chipList = targets.length
        ? make("div", "custom-task-targets", ...targets.map((target) => {
          const checked = Boolean(task.done?.[target.id]);
          const check = make("span", "task-check", checked ? "✓" : "");
          check.setAttribute("aria-hidden", "true");
          const copy = make("span", "custom-task-chip-copy",
            make("strong", "", target.label),
            ...(target.sub ? [make("small", "", target.sub)] : [])
          );
          const chip = make("button", "custom-task-chip", check, copy);
          chip.type = "button";
          chip.setAttribute("aria-pressed", String(checked));
          chip.addEventListener("click", () => {
            api.editRecord(() => {
              const current = api.currentServer();
              const item = (current.customTasks || []).find((entry) => entry.id === task.id);
              if (!item) return;
              if (!item.done) item.done = {};
              if (item.done[target.id]) delete item.done[target.id];
              else item.done[target.id] = true;
            });
          });
          return chip;
        }))
        : make("p", "account-note", "当前服还没有可勾选的" + (task.scope === "account" ? "账号" : "角色") + "。");

      return make("article", "custom-task-card",
        make("div", "custom-task-header", title, removeBtn),
        chipList
      );
    });

    panel.replaceChildren(head, ...cards);
  }

  byId("close-custom-task")?.addEventListener("click", () => customTaskDialog.close());
  byId("custom-task-presets")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-name]");
    if (!btn) return;
    byId("task-edit-name").value = btn.dataset.name;
    byId("task-edit-scope").value = btn.dataset.scope;
    byId("task-edit-cycle").value = btn.dataset.cycle;
  });
  byId("custom-task-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const api = app();
    if (!api) return;
    const name = byId("task-edit-name").value.trim().slice(0, 40);
    if (!name) return;
    const scope = byId("task-edit-scope").value === "account" ? "account" : "character";
    const cycle = byId("task-edit-cycle").value === "weekly" ? "weekly" : "daily";
    const now = new Date();
    const cycleDate = cycle === "weekly" ? Tracker.weeklyCycleKey(now) : Tracker.dailyCycleKey(now);

    api.editRecord(() => {
      const server = api.currentServer();
      const tasks = Array.isArray(server.customTasks) ? server.customTasks.slice() : [];
      if (tasks.length >= 50) {
        api.showToast("每个服最多添加 50 个自定义清单项");
        return;
      }
      tasks.push({
        id: Tracker.createId("task"),
        name,
        scope,
        cycle,
        cycleDate,
        done: {},
      });
      server.customTasks = tasks;
    }, "已添加清单项「" + name + "」");
    customTaskDialog.close();
  });

  // 8. 云端历史快照恢复（扩展恢复点弹窗）
  let recoveryTab = "local";
  const snapshotTime = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short",
  });

  async function renderCloudSnapshots() {
    const api = app();
    const list = byId("recovery-list");
    const message = byId("recovery-message");
    const sync = api?.getSync();
    if (!sync?.isAuthenticated()) {
      list.replaceChildren();
      message.textContent = "请先在右上角「设备同步」登录后查看云端历史快照。";
      return;
    }
    message.textContent = "正在读取云端历史快照…";
    list.replaceChildren();
    try {
      const { items = [] } = await sync.fetchHistory();
      if (recoveryTab !== "cloud") return;
      message.textContent = items.length ? "" : "云端暂无历史快照。";
      list.replaceChildren(...items.map((item) => {
        const reg = item.summary?.regular || { accounts: 0, characters: 0 };
        const sea = item.summary?.season || { accounts: 0, characters: 0 };
        const info = "常规 " + reg.accounts + " 账/" + reg.characters + " 角 · 赛季 " +
          sea.accounts + " 账/" + sea.characters + " 角 · " + snapshotTime.format(item.savedAt);
        const btn = make("button", "button button--secondary", "恢复");
        btn.type = "button";
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            const snap = await sync.fetchHistorySnapshot(item.revision);
            const current = api.getState();
            const restored = Tracker.normalizeAppState({ ...snap.data, activeServer: current.activeServer });
            const saved = await api.saveRestorable("恢复云端快照 #" + item.revision, restored, true);
            if (!saved) throw new Error("保存失败，请重试");
            api.render();
            byId("recovery-dialog").close();
            api.showToast("已恢复到云端快照 #" + item.revision);
          } catch (error) {
            message.textContent = error.message || "恢复云端快照失败。";
          } finally {
            btn.disabled = false;
          }
        });
        return make("div", "recovery-item",
          make("div", "", make("strong", "", "云端版本 #" + item.revision), make("small", "", info)),
          btn
        );
      }));
    } catch (error) {
      message.textContent = error.message || "无法读取云端历史快照。";
    }
  }

  byId("recovery-tabs")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-recovery-tab]");
    if (!btn) return;
    recoveryTab = btn.dataset.recoveryTab === "cloud" ? "cloud" : "local";
    for (const tab of byId("recovery-tabs").children) {
      tab.setAttribute("aria-selected", String(tab === btn));
    }
    byId("recovery-scope-note").textContent = recoveryTab === "cloud"
      ? "服务器端自动保留最近 30 次同步写入的完整快照，可跨设备回滚。"
      : "此浏览器保留最近 8 次批量变更的恢复点。";
    if (recoveryTab === "cloud") void renderCloudSnapshots();
    else void app()?.renderRecoveryPoints();
  });

  byId("open-recovery")?.addEventListener("click", () => {
    recoveryTab = "local";
    for (const tab of byId("recovery-tabs")?.children || []) {
      tab.setAttribute("aria-selected", String(tab.dataset.recoveryTab === "local"));
    }
    byId("recovery-scope-note").textContent = "此浏览器保留最近 8 次批量变更的恢复点。";
  });

  window.JingheFeatures = {
    openCharacterEdit,
    openStatsDialog,
    renderTasksPanel,
    tasksSummaryText,
    refreshOverview,
  };

  // 若上次停留在「日常/周常」页签，加载完成后补全渲染
  if (app()?.currentTool() === "tasks") {
    app().render();
  } else {
    refreshOverview();
  }
})();
