"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const { createMarketQuotes } = require("../market-quotes");
const { createSyncServer } = require("../server");
const Tracker = require("../tracker");
const SyncMerge = require("../sync-merge");

const origin = "https://jinghe.test";
const password = "增强测试口令 test-only";

async function listen(options = {}) {
  const server = createSyncServer({ origin, password, dbPath: ":memory:", trustProxy: false, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = "http://127.0.0.1:" + server.address().port;
  return {
    address,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
    request(path, { method = "GET", cookie, headers, data } = {}) {
      return fetch(address + path, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(data === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    },
  };
}

async function logIn(service) {
  const response = await service.request("/api/sync/login", {
    method: "POST",
    headers: { Origin: origin },
    data: { password },
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}

test("market-quotes fetches multi-page listings concurrently after page 1 and enforces force cooldown", async () => {
  let now = Date.parse("2026-11-17T05:30:00Z");
  const pagesRequested = [];
  let inFlight = 0;
  let peakConcurrency = 0;
  const getQuotes = createMarketQuotes({
    now: () => now,
    fetch: async (url) => {
      const page = Number(url.searchParams.get("pages"));
      pagesRequested.push(page);
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return Response.json({
        code: 200,
        data: {
          total: 450,
          list: [{
            GameId: 151, GoodsTypeId: 51, SpeciesGoodsUnitId: 16,
            AreaId: 700 + page, AreaName: "区" + page, ServerId: 1, ServerName: "一服",
            GoldPrice: 10, TotalNum: 100 * page, InventoryPiece: 1, Status: 0,
            UpdateTime: `2026-11-17T13:0${page}:00+08:00`,
          }],
        },
      });
    },
  });

  const first = await getQuotes("regular");
  assert.equal(pagesRequested[0], 1);
  assert.equal(pagesRequested.length, 5);
  assert.ok(peakConcurrency >= 2, `Expected concurrent fetches, got peak ${peakConcurrency}`);
  assert.equal(first.quotes.length, 5);

  // Within 60s cooldown, force=true returns cached result without extra upstream requests
  now += 30_000;
  await getQuotes("regular", { force: true });
  assert.equal(pagesRequested.length, 5);

  // After 60s cooldown, force=true bypasses 1-hour TTL and refetches
  now += 31_000;
  await getQuotes("regular", { force: true });
  assert.equal(pagesRequested.length, 10);
});

test("market-client tolerates local clock drift and supports manual force refresh cooldown", async () => {
  const source = readFileSync(join(__dirname, "../market-client.js"), "utf8");
  const elements = new Map();
  const requests = [];
  let now = Date.parse("2026-11-17T16:02:00Z"); // 2026-11-18 00:02 BJT (client ahead of server)
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, { textContent: "", addEventListener(name, fn) { this[name] = fn; } });
      }
      return elements.get(id);
    },
    addEventListener() {},
  };
  const window = {
    addEventListener() {},
    setInterval() {},
    setTimeout() {},
    clearTimeout() {},
    async fetch(url) {
      requests.push(url);
      return {
        ok: true,
        async json() {
          return {
            server: "regular",
            currency: "铸纹币",
            date: "2026-11-17",
            checkedAt: "2026-11-17T15:59:30Z",
            stale: false,
            quotes: [{ perYuan: 25, updatedAt: "2026-11-17T15:50:00Z" }],
          };
        },
      };
    },
  };
  runInNewContext(source, { document, window, Date: Clock, AbortController });
  const market = window.JingheMarket.mount();
  market.selectServer("regular");
  await new Promise(setImmediate);

  assert.equal(elements.get("market-result").hidden, false);
  assert.equal(elements.get("market-ratio").textContent, "1元=25.0000万个");
  assert.equal(requests[0], "/api/market/quotes?server=regular");

  elements.get("market-manual-refresh").click();
  await new Promise(setImmediate);
  assert.equal(requests[1], "/api/market/quotes?server=regular&force=1");

  // Second manual refresh within 60s falls back to non-force
  elements.get("market-manual-refresh").click();
  await new Promise(setImmediate);
  assert.equal(requests[2], "/api/market/quotes?server=regular");
});

test("server exposes healthcheck, security headers, ETag/304, multi-hop XFF, history, SSE, and market history", async (t) => {
  const quoteSnap = {
    server: "regular",
    currency: "铸纹币",
    date: "2026-11-17",
    checkedAt: "2026-11-17T05:30:00.000Z",
    stale: false,
    quotes: [{ areaId: 701, serverId: 1, areaName: "大区", serverName: "一服", perYuan: 12.5, updatedAt: "2026-11-17T05:00:00.000Z" }],
  };
  const service = await listen({
    trustProxy: true,
    getMarketQuotes: async (server) => ({ ...quoteSnap, server, currency: server === "season" ? "金币" : "铸纹币" }),
  });
  t.after(() => service.close());

  // Health & security headers
  const health = await service.request("/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get("referrer-policy"), "no-referrer");
  assert.equal(health.headers.get("x-frame-options"), "DENY");

  // Static CSP, ETag 304, versioned immutable cache, removed coa-*.webp
  const html = await service.request("/");
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-security-policy"), /default-src 'self'/);
  const etag = html.headers.get("etag");
  assert.ok(etag);
  const notMod = await service.request("/", { headers: { "If-None-Match": etag } });
  assert.equal(notMod.status, 304);

  const versioned = await service.request("/features.js?v=0123456789ab", { method: "HEAD" });
  assert.equal(versioned.status, 200);
  assert.match(versioned.headers.get("cache-control"), /immutable/);
  const iconHash = createHash("sha256").update(readFileSync(join(__dirname, "../assets/app-icon.png"))).digest("hex").slice(0, 12);
  const iconRes = await service.request(`/assets/app-icon.png?v=${iconHash}`, { method: "HEAD" });
  assert.equal(iconRes.status, 200);
  assert.match(iconRes.headers.get("cache-control"), /immutable/);
  assert.equal((await service.request("/manifest.webmanifest", { method: "HEAD" })).status, 200);
  assert.equal((await service.request("/sw.js", { method: "HEAD" })).status, 200);
  assert.equal((await service.request("/coa-scene.webp", { method: "HEAD" })).status, 404);

  // Market history recorded from quotes
  const qRes = await service.request("/api/market/quotes?server=regular");
  assert.equal(qRes.status, 200);
  const mhRes = await service.request("/api/market/history?server=regular&days=7");
  assert.equal(mhRes.status, 200);
  const mhData = await mhRes.json();
  assert.equal(mhData.points.length, 1);
  assert.equal(mhData.points[0].perYuan, 12.5);

  // Multi-hop XFF rate limiting uses client IP, not private proxy IP
  for (let i = 0; i < 8; i += 1) {
    const r = await service.request("/api/sync/login", {
      method: "POST",
      headers: { Origin: origin, "X-Forwarded-For": "203.0.113.5, 10.0.0.2" },
      data: { password: "wrong" },
    });
    assert.equal(r.status, 401);
  }
  const blocked = await service.request("/api/sync/login", {
    method: "POST",
    headers: { Origin: origin, "X-Forwarded-For": "203.0.113.5, 10.0.0.3" },
    data: { password: "wrong" },
  });
  assert.equal(blocked.status, 429);
  const otherClient = await service.request("/api/sync/login", {
    method: "POST",
    headers: { Origin: origin, "X-Forwarded-For": "203.0.113.9, 10.0.0.2" },
    data: { password: "wrong" },
  });
  assert.equal(otherClient.status, 401);

  // Sync ETag, History & SSE
  const cookie = await logIn(service);
  const state0 = await service.request("/api/sync/state", { cookie });
  assert.equal(state0.status, 200);
  const stateEtag = state0.headers.get("etag");
  assert.equal(stateEtag, '"rev-0"');
  const state304 = await service.request("/api/sync/state", { cookie, headers: { "If-None-Match": stateEtag } });
  assert.equal(state304.status, 304);

  // Connect SSE
  const sseAbort = new AbortController();
  const sseResponse = await fetch(service.address + "/api/sync/events", {
    headers: { Cookie: cookie },
    signal: sseAbort.signal,
  });
  assert.equal(sseResponse.status, 200);
  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  const firstChunk = decoder.decode((await reader.read()).value);
  assert.match(firstChunk, /"revision":0/);

  // Write state -> triggers history entry & SSE revision 1
  const payload = Tracker.createAppState();
  payload.servers.regular.accounts.push(Tracker.createAccount("云端快照测试"));
  const putRes = await service.request("/api/sync/state", {
    method: "PUT", cookie, headers: { Origin: origin }, data: { revision: 0, data: payload },
  });
  assert.equal(putRes.status, 200);

  const secondChunk = decoder.decode((await reader.read()).value);
  assert.match(secondChunk, /"revision":1/);
  sseAbort.abort();

  const histList = await (await service.request("/api/sync/history", { cookie })).json();
  assert.equal(histList.items.length, 1);
  assert.equal(histList.items[0].revision, 1);
  assert.equal(histList.items[0].summary.regular.accounts, 1);

  const histSnap = await (await service.request("/api/sync/history?revision=1", { cookie })).json();
  assert.equal(histSnap.revision, 1);
  assert.equal(histSnap.data.servers.regular.accounts[0].name, "云端快照测试");
});

test("tracker handles character meta, ignored raids, archived characters, customTasks, activityLog, and reset schedule", () => {
  const app = Tracker.createAppState();
  app.dailyDate = "2026-11-16";
  const regular = app.servers.regular;
  const account = Tracker.createAccount("主号", "regular");
  const mainChar = Tracker.createCharacter("大号", regular.activeRaids, regular.maxAttempts);
  mainChar.job = "魔剑士";
  mainChar.tags = ["主力", "主力", "搬砖"];
  mainChar.note = "本周必打";
  mainChar.ignoredRaids = ["沙影黑巢"];
  mainChar.staminaDone = true;

  const altChar = Tracker.createCharacter("仓库号", regular.activeRaids, regular.maxAttempts);
  altChar.archived = true;
  account.zones[0].characters.push(mainChar, altChar);
  regular.accounts.push(account);
  Tracker.recordRaidClear(regular, account, mainChar, mainChar.raids[0]);
  regular.customTasks = [
    { id: "t1", name: "虚空试界", scope: "character", cycle: "daily", cycleDate: "2026-11-16", done: { [mainChar.id]: true } },
    { id: "t2", name: "周常商店", scope: "account", cycle: "weekly", cycleDate: "2026-11-16", done: { [account.id]: true } },
  ];

  const normalized = Tracker.normalizeAppState(app);
  const normMain = normalized.servers.regular.accounts[0].zones[0].characters[0];
  assert.deepEqual(normMain.tags, ["主力", "搬砖"]);
  assert.equal(normMain.job, "魔剑士");
  assert.deepEqual(normMain.ignoredRaids, ["沙影黑巢"]);

  const summary = Tracker.summarize(normalized.servers.regular, { repeatable: true });
  assert.equal(summary.characterCount, 1);
  assert.equal(summary.archivedCount, 1);
  assert.equal(summary.staminaPending, 0);
  // 4 active raids - 1 ignored = 3 active raids for mainChar; 1 already cleared -> 2 remaining pending
  assert.equal(summary.raidsPending, 3);

  // Rename raid updates ignoredRaids too
  const renamed = Tracker.renameRaid(normalized.servers.regular, "沙影黑巢", "沙影新巢");
  assert.deepEqual(renamed.server.accounts[0].zones[0].characters[0].ignoredRaids, ["沙影新巢"]);

  // Next day (Tuesday 2026-11-17 06:00 BJT): daily task resets, weekly task preserved, activityLog captured
  const tuesday = Tracker.ensureDailyReset(normalized, new Date("2026-11-17T06:00:00+08:00"));
  assert.equal(tuesday.reset, true);
  const regTue = tuesday.state.servers.regular;
  assert.equal(regTue.activityLog.length, 1);
  assert.equal(regTue.activityLog[0].date, "2026-11-16");
  assert.equal(regTue.activityLog[0].staminaDone, 1);
  assert.equal(regTue.activityLog[0].raidClears, 1);
  assert.deepEqual(regTue.customTasks[0].done, {});
  assert.deepEqual(regTue.customTasks[1].done, { [account.id]: true });

  // Next Monday 06:00 BJT: weekly task resets
  const nextMonday = Tracker.ensureDailyReset(tuesday.state, new Date("2026-11-23T06:00:00+08:00"));
  assert.deepEqual(nextMonday.state.servers.regular.customTasks[1].done, {});

  // Reset schedule check (Tuesday 12:00 BJT -> next raid reset is Wednesday)
  const schedule = Tracker.getResetSchedule("season", new Date("2026-11-17T12:00:00+08:00"));
  assert.ok(schedule.nextDailyAt > Date.parse("2026-11-17T12:00:00+08:00"));
  assert.equal(schedule.nextRaidResetAt, Date.parse("2026-11-18T10:00:00+08:00"));
  assert.equal(schedule.latestRaidResetAt, Date.parse("2026-11-16T10:00:00+08:00"));
});

test("sync-merge merges character meta, customTasks, and activityLog cleanly", () => {
  const base = Tracker.createAppState();
  const account = Tracker.createAccount("账号", "regular");
  const c1 = Tracker.createCharacter("角色1", base.servers.regular.activeRaids, 3);
  const c2 = Tracker.createCharacter("角色2", base.servers.regular.activeRaids, 3);
  account.zones[0].characters.push(c1, c2);
  base.servers.regular.accounts.push(account);
  base.servers.regular.customTasks = [
    { id: "t1", name: "虚空", scope: "character", cycle: "daily", cycleDate: "2026-11-16", done: {} },
  ];

  const local = JSON.parse(JSON.stringify(base));
  local.servers.regular.accounts[0].zones[0].characters[0].job = "魔剑士";
  local.servers.regular.customTasks[0].done[c1.id] = true;
  local.servers.regular.activityLog = [{ date: "2026-11-15", staminaDone: 2, raidClears: 3, byRaid: { "魔棋战局": 3 } }];

  const remote = JSON.parse(JSON.stringify(base));
  remote.servers.regular.accounts[0].zones[0].characters[0].note = "主力";
  remote.servers.regular.customTasks[0].done[c2.id] = true;
  remote.servers.regular.activityLog = [{ date: "2026-11-16", staminaDone: 1, raidClears: 2, byRaid: { "魔棋战局": 2 } }];

  const merged = SyncMerge.merge(base, local, remote, "local");
  assert.deepEqual(merged.conflicts, []);
  const mChar = merged.data.servers.regular.accounts[0].zones[0].characters[0];
  assert.equal(mChar.job, "魔剑士");
  assert.equal(mChar.note, "主力");
  assert.deepEqual(merged.data.servers.regular.customTasks[0].done, { [c1.id]: true, [c2.id]: true });
  assert.equal(merged.data.servers.regular.activityLog.length, 2);
});

test("index.html static asset ?v= hashes match disk bytes and icon assets are versioned", () => {
  const html = readFileSync(join(__dirname, "../index.html"), "utf8");
  const versionedRefs = [...html.matchAll(/(?:href|src)="\.\/([^"?]+)\?v=([a-f0-9]{12})"/g)];
  assert.ok(versionedRefs.length >= 14, `Expected >=14 versioned refs, got ${versionedRefs.length}`);
  for (const [, relPath, actualHash] of versionedRefs) {
    const fileBytes = readFileSync(join(__dirname, "../", relPath));
    const expectedHash = createHash("sha256").update(fileBytes).digest("hex").slice(0, 12);
    assert.equal(actualHash, expectedHash, `Hash mismatch for ${relPath}`);
  }
  const unversionedIcons = [...html.matchAll(/assets\/app-icon\.png(?!\?v=[a-f0-9]{12})/g)];
  assert.equal(unversionedIcons.length, 0, "All app-icon.png references in index.html must include ?v= hash");
  const iconMatches = [...html.matchAll(/assets\/app-icon\.png\?v=([a-f0-9]{12})/g)];
  assert.equal(iconMatches.length, 3, "Expected favicon, apple-touch-icon, and brand-icon to reference versioned app-icon.png");
});

test("upgrading a stripped legacy cache preserves profiles, offline edits and subsequent intentional clears", async () => {
  const source = readFileSync(join(__dirname, "../sync-client.js"), "utf8");
  const oldKey = "jinghe-assistant-sync-checkpoint-v1";
  const { dailyDate, dailyResetHour, servers } = Tracker.ensureDailyReset(Tracker.createAppState()).state;
  const account = Tracker.createAccount("主号", "regular");
  const character = Tracker.createCharacter("角色", servers.regular.activeRaids, 3);
  account.zones[0].characters.push(character);
  servers.regular.accounts.push(account);
  const stripped = { dailyDate, dailyResetHour, servers };
  const full = structuredClone(stripped);
  const zoneOf = (data) => data.servers.regular.accounts[0].zones[0];
  zoneOf(full).grandAnthemExpiresAt = Date.now() + 86400000;
  Object.assign(zoneOf(full).characters[0], {
    uid: "00123456", resistance: 5600, smallAnthemExpiresAt: Date.now() + 7200000,
  });

  for (const lostReply of [false, true]) {
    let remote = { revision: 2, data: full };
    const legacy = JSON.stringify({
      savedAt: 1,
      base: lostReply ? { revision: 1, data: stripped } : remote,
      pending: lostReply ? { revision: 1, data: full } : { revision: 2, data: stripped },
    });
    const cache = new Map([[oldKey, legacy]]);
    let local = structuredClone(stripped);
    zoneOf(local).characters[0].note = "离线记录";
    const writes = [];
    let tick;
    const node = {
      dataset: {}, addEventListener() {}, setAttribute() {}, replaceChildren() {},
      querySelector() { return {}; }, querySelectorAll() { return []; },
    };
    const document = { getElementById: () => node, addEventListener() {} };
    const window = {
      Tracker, JingheSyncMerge: SyncMerge, navigator: {}, location: { hash: "" }, addEventListener() {},
      localStorage: { getItem: (key) => cache.get(key) ?? null, setItem: (key, value) => cache.set(key, value) },
      setTimeout(fn, ms) { if (ms < 15000) tick = fn; }, clearTimeout() {},
      async fetch(path, options) {
        if (path === "/api/sync/status") return Response.json({ authenticated: true });
        if (options.method === "PUT") {
          writes.push(options.headers["X-Jinghe-Schema"]);
          remote = { revision: remote.revision + 1, data: JSON.parse(options.body).data };
        }
        return Response.json(remote);
      },
    };
    runInNewContext(source, { window, document, AbortController, URLSearchParams, Date });
    const sync = window.JingheSync.mount({
      getSnapshot: () => local,
      applySnapshot: (data) => { local = data; return true; },
    });
    tick();
    await new Promise(setImmediate);
    const expected = structuredClone(full);
    zoneOf(expected).characters[0].note = "离线记录";
    assert.deepEqual(remote.data, expected);
    assert.deepEqual(writes, [String(Tracker.SYNC_SCHEMA)]);
    assert.equal(cache.get(oldKey), legacy);
    assert.equal(cache.size, 2);

    delete zoneOf(local).characters[0].uid;
    sync.localChanged();
    tick();
    await new Promise(setImmediate);
    delete zoneOf(expected).characters[0].uid;
    assert.deepEqual(remote.data, expected);
  }
});

function jinquanValues(role) {
  return Tracker.JINQUAN_FIELDS.map(({ key }) => role[key]);
}

function jinquanSeed() {
  const state = Tracker.createAppState();
  const server = state.servers.regular;
  server.activeRaids = ["金权蚀局", "铸骨迷巢"];
  const account = Tracker.createAccount("账号", "regular");
  server.accounts.push(account);
  for (const name of ["一号", "二号"]) {
    account.zones[0].characters.push(Tracker.createCharacter(name, server.activeRaids, 3));
  }
  return state;
}

function jinquanArgs(state, index = 0) {
  const server = state.servers.regular;
  const account = server.accounts[0];
  const role = account.zones[0].characters[index];
  return [server, account, role, role.raids.find(({ name }) => name === "金权蚀局")];
}

test("金权通关只增加确认的难度，超过上限、其他副本或额度不足时不能误扣", () => {
  const state = jinquanSeed();
  const args = jinquanArgs(state);
  const [server, account, role, raid] = args;
  role.jinquanStory1Negative = 9;
  const plain = Tracker.recordRaidClear(...args);
  assert.ok(plain);
  assert.deepEqual(jinquanValues(role), [9, undefined]);
  const story = Tracker.recordRaidClear(...args, "jinquanStory1Negative");
  assert.ok(story);
  assert.deepEqual(Tracker.jinquanStatuses(role), ["故事消极"]);
  const saved = structuredClone(state);
  for (const invalid of ["jinquanStory1Negative", "resistance"]) {
    assert.equal(Tracker.recordRaidClear(...args, invalid), null);
  }
  assert.equal(Tracker.recordRaidClear(server, account, role, role.raids[1], "jinquanElite1Negative"), null);
  assert.deepEqual(state, saved);
  const elite = Tracker.recordRaidClear(...args, "jinquanElite1Negative");
  assert.ok(elite);
  assert.equal(Tracker.recordRaidClear(...args, "jinquanElite1Negative"), null);
  assert.deepEqual(jinquanValues(role), [10, 1]);
  assert.deepEqual(jinquanValues(jinquanArgs(state, 1)[2]), [undefined, undefined]);
  assert.equal(raid.remaining, 0);
  assert.equal(Tracker.getAccountRaidQuota(account).remaining, 177);
  const restored = jinquanArgs(Tracker.parseBackupText(JSON.stringify(Tracker.formatBackup(state))).app);
  for (const id of [plain, story, elite]) assert.equal(Tracker.undoRaidClear(...restored, id), true);
  assert.equal(Tracker.undoRaidClear(...restored, elite), false);
  assert.deepEqual(jinquanValues(restored[2]), [9, undefined]);
  assert.equal(restored[3].remaining, 3);
  assert.equal(Tracker.getAccountRaidQuota(restored[1]).remaining, 180);
});

test("金权可乱序撤销同一难度的记录，保留未录入和零次的区别", () => {
  for (const initial of [undefined, 0, 7]) {
    const args = jinquanArgs(jinquanSeed());
    const role = args[2];
    Tracker.setJinquanCount(role, "jinquanElite1Negative", initial);
    const ids = [0, 1, 2].map(() => Tracker.recordRaidClear(...args, "jinquanElite1Negative"));
    for (const [step, i] of [1, 0, 2].entries()) {
      assert.ok(Tracker.undoRaidClear(...args, ids[i]));
      assert.equal(role.jinquanElite1Negative, step === 2 ? initial : (initial ?? 0) + 2 - step);
    }
    assert.equal(Object.hasOwn(role, "jinquanElite1Negative"), initial !== undefined);
  }
});

test("金权手动更正只解除该难度此前的联动，刷新后撤销也不会破坏更正", () => {
  for (const corrected of [undefined, 0, 1, 7]) {
    const state = jinquanSeed();
    const args = jinquanArgs(state);
    const role = args[2];
    const old = Tracker.recordRaidClear(...args, "jinquanStory1Negative");
    const elite = Tracker.recordRaidClear(...args, "jinquanElite1Negative");
    Tracker.setJinquanCount(role, "jinquanStory1Negative", 3);
    Tracker.setJinquanCount(role, "jinquanStory1Negative", corrected);
    const latest = Tracker.recordRaidClear(...args, "jinquanStory1Negative");
    const restored = jinquanArgs(Tracker.normalizeAppState(state));
    assert.ok(Tracker.undoRaidClear(...restored, old));
    assert.deepEqual(jinquanValues(restored[2]), [(corrected ?? 0) + 1, 1]);
    assert.ok(Tracker.undoRaidClear(...restored, latest));
    assert.ok(Tracker.undoRaidClear(...restored, elite));
    assert.deepEqual(jinquanValues(restored[2]), [corrected, undefined]);
  }
});

test("金权同步冲突只保留所选通关对应的消极，独立的手动录入照常合并", () => {
  const base = jinquanSeed();
  const local = structuredClone(base);
  const remote = structuredClone(base);
  const left = Tracker.recordRaidClear(...jinquanArgs(local), "jinquanStory1Negative");
  const right = Tracker.recordRaidClear(...jinquanArgs(remote), "jinquanElite1Negative");
  jinquanArgs(remote, 1)[2].jinquanStory1Negative = 6;
  for (const side of ["local", "remote"]) {
    const { data, conflicts } = SyncMerge.merge(base, local, remote, side);
    assert.match(conflicts[0].items[0].local.context, /故事 1 消极 \+1/);
    assert.match(conflicts[0].items[0].remote.context, /精英 1 消极 \+1/);
    const args = jinquanArgs(data);
    assert.deepEqual(jinquanValues(args[2]), side === "local" ? [1, undefined] : [undefined, 1]);
    assert.equal(jinquanArgs(data, 1)[2].jinquanStory1Negative, 6);
    assert.ok(Tracker.undoRaidClear(...args, side === "local" ? left : right));
    assert.deepEqual(jinquanValues(args[2]), [undefined, undefined]);
  }
});

test("两名角色并发消耗最后一次账号额度时，被拒绝的通关不会留下消极次数", () => {
  const base = jinquanSeed();
  Tracker.setAccountRaidQuota(jinquanArgs(base)[1], null, { remaining: 1, maxAttempts: 180 });
  const local = structuredClone(base);
  const remote = structuredClone(base);
  Tracker.recordRaidClear(...jinquanArgs(local, 0), "jinquanStory1Negative");
  Tracker.recordRaidClear(...jinquanArgs(remote, 1), "jinquanElite1Negative");
  for (const side of ["local", "remote"]) {
    const { data, conflicts } = SyncMerge.merge(base, local, remote, side);
    assert.ok(conflicts.some(({ kind }) => kind === "raid-quota"));
    const kept = jinquanArgs(data, side === "local" ? 0 : 1);
    const rejected = jinquanArgs(data, side === "local" ? 1 : 0);
    assert.equal(kept[3].remaining, 2);
    assert.deepEqual(jinquanValues(kept[2]), side === "local" ? [1, undefined] : [undefined, 1]);
    assert.equal(rejected[3].remaining, 3);
    assert.deepEqual(jinquanValues(rejected[2]), [undefined, undefined]);
  }
});

test("选择另一设备上的手动更正后，撤销同时发生的金权通关不会冲掉更正", () => {
  const base = jinquanSeed();
  const local = structuredClone(base);
  const remote = structuredClone(base);
  const id = Tracker.recordRaidClear(...jinquanArgs(local), "jinquanStory1Negative");
  Tracker.setJinquanCount(jinquanArgs(remote)[2], "jinquanStory1Negative", 8);
  const { data, conflicts } = SyncMerge.merge(base, local, remote, "remote");
  assert.ok(conflicts.length);
  const args = jinquanArgs(data);
  assert.equal(Tracker.getRaidClears(args[3])[0].jinquan.before, undefined);
  assert.equal(Tracker.getRaidClears(jinquanArgs(local)[3])[0].jinquan.before, null);
  assert.ok(Tracker.undoRaidClear(...args, id));
  assert.equal(args[2].jinquanStory1Negative, 8);
});

test("逐项解决冲突时对消极字段单独选边不会被通关选边覆盖", () => {
  const base = jinquanSeed();
  const baseArgs = jinquanArgs(base);
  Tracker.setJinquanCount(baseArgs[2], "jinquanStory1Negative", 2);
  const c0 = Tracker.recordRaidClear(...baseArgs, "jinquanStory1Negative");
  const local = structuredClone(base);
  const remote = structuredClone(base);
  const localArgs = jinquanArgs(local);
  assert.ok(Tracker.undoRaidClear(...localArgs, c0));
  Tracker.setJinquanCount(localArgs[2], "jinquanStory1Negative", 8);
  const c1 = Tracker.recordRaidClear(...jinquanArgs(remote), "jinquanStory1Negative");
  const initial = SyncMerge.merge(base, local, remote);
  const quotaConflict = initial.conflicts.find(({ kind }) => kind === "raid-quota");
  const fieldConflict = initial.conflicts.find(({ id }) => id.includes("jinquanStory1Negative"));
  assert.ok(quotaConflict && fieldConflict);
  const { data } = SyncMerge.merge(base, local, remote, {
    [quotaConflict.id]: "remote",
    [fieldConflict.id]: "local",
  });
  const merged = jinquanArgs(data);
  assert.equal(merged[2].jinquanStory1Negative, 8);
  assert.deepEqual(Tracker.getRaidClears(merged[3]).map(({ id }) => id), [c0, c1]);
  assert.ok(Tracker.undoRaidClear(...merged, c1));
  assert.equal(merged[2].jinquanStory1Negative, 8);
});

test("金权按单个角色和难度满 10 次转为标记，更正不影响另一角色或难度", () => {
  const t = Tracker;
  const a = { jinquanStory1Negative: 9, jinquanElite1Negative: 1 };
  const b = { jinquanStory1Negative: 2, jinquanElite1Negative: 9 };
  assert.deepEqual(t.jinquanStatuses(a), []);
  assert.deepEqual(t.jinquanStatuses(b), []);
  a.jinquanStory1Negative = t.normalizeJinquanCount("１０");
  assert.equal(a.jinquanStory1Negative, 10);
  assert.deepEqual(t.jinquanStatuses(a), ["故事消极"]);
  a.jinquanElite1Negative = t.normalizeJinquanCount(11);
  assert.equal(a.jinquanElite1Negative, 10);
  assert.deepEqual(t.jinquanStatuses(a), ["故事消极", "精英消极"]);
  assert.deepEqual(jinquanValues(b), [2, 9]);
  a.jinquanStory1Negative = 9;
  assert.deepEqual(t.jinquanStatuses(a), ["精英消极"]);
  assert.deepEqual(jinquanValues(a), [9, 10]);
  delete a.jinquanElite1Negative;
  assert.deepEqual(t.jinquanStatuses(a), []);
});

test("金权消极次数按角色和难度独立累计，跨周期、停用副本及备份往返均保留", () => {
  const t = Tracker;
  for (const raw of [undefined, null, "", "  ", -1, "1.5", "1e2", "2,1", Number.MAX_SAFE_INTEGER]) {
    assert.equal(t.normalizeJinquanCount(raw), undefined);
  }
  assert.equal(t.normalizeJinquanCount("０"), 0);
  assert.equal(t.normalizeJinquanCount("1,023"), 10);
  const state = t.createAppState();
  state.dailyDate = "2026-12-15";
  const server = state.servers.regular;
  server.activeRaids = ["金权蚀局", "铸骨迷巢"];
  const account = t.createAccount("账号甲", "regular");
  account.zones.push(t.createZone("二区"));
  const other = t.createAccount("账号乙", "regular");
  server.accounts.push(account, other);
  for (const zone of [...account.zones, ...other.zones]) {
    zone.characters.push(t.createCharacter("同名角色", server.activeRaids, server.maxAttempts));
  }
  const roles = (a) => a.zones.flatMap((z) => z.characters);
  const [first, second] = roles(account);
  assert.deepEqual(jinquanValues(first), [undefined, undefined]);
  const before = t.summarize(server);
  first.jinquanStory1Negative = 0;
  first.jinquanElite1Negative = 8;
  second.jinquanStory1Negative = 23;
  assert.deepEqual(t.summarize(server), before);
  assert.deepEqual(jinquanValues(roles(other)[0]), [undefined, undefined]);
  second.archived = true;
  const next = t.ensureDailyReset(state, new Date("2026-12-21T06:01:00+08:00")).state;
  for (const raidName of ["金权蚀局", ""]) {
    next.servers.regular = t.resetRaidCycle(next.servers.regular, { raidName });
  }
  for (const enabled of [false, true]) {
    next.servers.regular = t.toggleActiveRaid(next.servers.regular, "金权蚀局").server;
    assert.equal(next.servers.regular.activeRaids.includes("金权蚀局"), enabled);
    assert.deepEqual(roles(next.servers.regular.accounts[0]).map(jinquanValues), [[0, 8], [10, undefined]]);
  }
  const saved = t.parseBackupText(JSON.stringify(t.formatBackup(next))).app;
  const restored = roles(saved.servers.regular.accounts[0]);
  assert.equal(restored[0].jinquanStory1Negative, 0);
  assert.equal(restored[1].jinquanElite1Negative, undefined);
  assert.equal(restored[1].jinquanStory1Negative, 10);
  assert.deepEqual(t.jinquanStatuses(restored[1]), ["故事消极"]);
  assert.deepEqual(restored.map(jinquanValues), [[0, 8], [10, undefined]]);
});

test("金权两列独立同步，同一难度的不同读数提示冲突，旧页面不能擦除零次", () => {
  const state = Tracker.createAppState();
  const account = Tracker.createAccount("主号", "regular");
  const character = Tracker.createCharacter("角色", state.servers.regular.activeRaids, 3);
  account.zones[0].characters.push(character);
  state.servers.regular.accounts.push(account);
  const get = (doc) => doc.servers.regular.accounts[0].zones[0].characters[0];
  character.uid = "00123";
  const local = structuredClone(state);
  const remote = structuredClone(state);
  get(local).jinquanStory1Negative = 0;
  get(remote).jinquanElite1Negative = 6;
  const { data, conflicts } = SyncMerge.merge(state, local, remote);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(jinquanValues(get(data)), [0, 6]);
  get(remote).jinquanStory1Negative = 2;
  assert.match(SyncMerge.merge(state, local, remote).conflicts[0].path, /金权消极.*故事 1/);
  delete character.uid;
  assert.deepEqual(Tracker.profileOmissions(data, state, 3).map(([, key]) => key),
    ["jinquanStory1Negative", "jinquanElite1Negative"]);
});

test("sw.js v15 precaches versioned icon, scopes cleanup to app cache prefix, and waits for cache writes", async () => {
  const swSource = readFileSync(join(__dirname, "../sw.js"), "utf8");
  const iconHash = createHash("sha256").update(readFileSync(join(__dirname, "../assets/app-icon.png"))).digest("hex").slice(0, 12);
  const listeners = new Map();
  const cacheStore = new Map([
    ["other-app-v1", new Map([
      ["/", "OTHER_APP_HTML"],
      ["https://jinghe.test/styles.css?v=test12345678", "OTHER_APP_CSS"],
      ["/foo", "keep"],
    ])],
    ["jinghe-assistant-shell-v14", new Map([["/", "old"]])],
  ]);
  const waitPromises = [];
  const self = {
    location: { origin: "https://jinghe.test" },
    addEventListener(type, fn) { listeners.set(type, fn); },
    skipWaiting() { return Promise.resolve(); },
    clients: { claim() { return Promise.resolve(); } },
  };
  const caches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async addAll(urls) { for (const u of urls) bucket.set(u, name === "jinghe-assistant-shell-v15" && u === "/" ? "JINGHE_V15_HTML" : "precached"); },
        async put(req, res) { bucket.set(typeof req === "string" ? req : req.url, res); },
        async match(req) { return bucket.get(typeof req === "string" ? req : req.url); },
      };
    },
    async keys() { return [...cacheStore.keys()]; },
    async delete(name) { return cacheStore.delete(name); },
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      for (const bucket of cacheStore.values()) {
        if (bucket.has(key)) return bucket.get(key);
      }
      return undefined;
    },
  };
  let failNetwork = false;
  const fetchCalls = [];
  const fetch = async (req) => {
    if (failNetwork) throw new Error("offline");
    fetchCalls.push(typeof req === "string" ? req : req.url);
    return { ok: true, clone() { return { cloned: true }; } };
  };

  runInNewContext(swSource, { self, caches, fetch, URL, Response });

  await new Promise((resolve) => {
    const ev = { waitUntil(p) { waitPromises.push(p); resolve(p); } };
    listeners.get("install")(ev);
  });
  await Promise.all(waitPromises.splice(0));
  const v15Bucket = cacheStore.get("jinghe-assistant-shell-v15");
  assert.ok(v15Bucket, "Expected jinghe-assistant-shell-v15 cache to be created");
  assert.equal(v15Bucket.get(`/assets/app-icon.png?v=${iconHash}`), "precached");

  await new Promise((resolve) => {
    const ev = { waitUntil(p) { waitPromises.push(p); resolve(p); } };
    listeners.get("activate")(ev);
  });
  await Promise.all(waitPromises.splice(0));
  assert.equal(cacheStore.has("jinghe-assistant-shell-v14"), false, "Old app shell cache should be deleted");
  assert.equal(cacheStore.has("other-app-v1"), true, "Unrelated same-origin caches must be preserved");

  let responded;
  await new Promise((resolve) => {
    const ev = {
      request: { method: "GET", url: "https://jinghe.test/styles.css?v=test12345678", mode: "cors" },
      respondWith(p) { responded = p; resolve(); },
      waitUntil(p) { waitPromises.push(p); },
    };
    listeners.get("fetch")(ev);
  });
  await responded;
  assert.ok(waitPromises.length >= 1, "Cache put should be registered via event.waitUntil");
  await Promise.all(waitPromises.splice(0));
  assert.equal(fetchCalls.length, 1, "Same-URL asset in other-app-v1 must not short-circuit jinghe cache");
  assert.ok(v15Bucket.has("https://jinghe.test/styles.css?v=test12345678"));

  failNetwork = true;
  let offlineNav;
  await new Promise((resolve) => {
    const ev = {
      request: { method: "GET", url: "https://jinghe.test/", mode: "navigate" },
      respondWith(p) { offlineNav = p; resolve(); },
      waitUntil(p) { waitPromises.push(p); },
    };
    listeners.get("fetch")(ev);
  });
  assert.equal(await offlineNav, "JINGHE_V15_HTML", "Offline navigate must match jinghe cache, not other-app-v1");
});

test("features.js handles daily trend empty/zero states, market presets, and trend chart edge cases", async () => {
  const featuresSource = readFileSync(join(__dirname, "../features.js"), "utf8");

  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...names) { for (const n of names) this.set.add(n); }
    remove(...names) { for (const n of names) this.set.delete(n); }
    toggle(name, force) {
      if (force === undefined) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name); return true;
      }
      if (force) this.set.add(name); else this.set.delete(name);
      return Boolean(force);
    }
    contains(name) { return this.set.has(name); }
  }

  class FakeEl {
    constructor(tag, id = "") {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.value = "";
      this._textContent = "";
      this.classList = new FakeClassList(this);
      this.title = "";
    }
    set className(val) { this.classList.set = new Set(String(val || "").split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classList.set].join(" "); }
    set textContent(val) { this._textContent = String(val ?? ""); this.children = []; }
    get textContent() {
      if (this.children.length) return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
      return this._textContent;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === "string") this._textContent += n;
        else if (n) { n.parentNode = this; this.children.push(n); }
      }
    }
    replaceChildren(...nodes) { this.children = []; this._textContent = ""; this.append(...nodes); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
      if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, extra = {}) {
      const target = extra.target || this;
      const event = { target, preventDefault() {}, ...extra };
      for (const fn of this.listeners.get(type) || []) fn(event);
      return event;
    }
    closest(selector) {
      let cur = this;
      const attrMatch = selector.match(/^button\[(.+)\]$/);
      while (cur) {
        if (attrMatch && cur.tagName === "BUTTON" && cur.attributes.has(attrMatch[1])) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const attrMatch = selector.match(/^button\[(.+)\]$/);
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (typeof ch === "string") continue;
          if (attrMatch && ch.tagName === "BUTTON" && ch.attributes.has(attrMatch[1])) out.push(ch);
          else if (!attrMatch && (ch.classList.contains(selector.replace(/^\./, "")) || ch.tagName.toLowerCase() === selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }

  const byIdMap = new Map();
  const regEl = (id, tag = "div") => { const el = new FakeEl(tag, id); byIdMap.set(id, el); return el; };
  for (const id of [
    "theme-toggle", "stats-dialog", "stats-cards", "stats-raid-bars", "stats-daily-chart",
    "open-stats", "close-stats", "stats-range-tabs", "market-tools-dialog", "open-market-tools",
    "close-market-tools", "market-calc-coins", "market-calc-rmb", "market-calc-net",
    "market-calc-coins-label", "market-tools-rate-note", "market-fee-tabs", "market-chart-range",
    "market-chart-stats", "market-chart-wrap", "cycle-countdown", "mobile-countdown",
  ]) {
    regEl(id, id.includes("dialog") ? "dialog" : id.includes("calc-coins") || id.includes("calc-rmb") ? "input" : "div");
  }
  const presetsWrap = regEl("market-calc-presets");
  const presetBtns = {};
  for (const v of ["10", "50", "100", "500"]) {
    const b = new FakeEl("button");
    b.setAttribute("data-coins", v);
    presetBtns[v] = b;
    presetsWrap.append(b);
  }
  const feeTabs = byIdMap.get("market-fee-tabs");
  const fee5 = new FakeEl("button");
  fee5.setAttribute("data-fee", "5");
  feeTabs.append(fee5);
  const statsTabs = byIdMap.get("stats-range-tabs");
  for (const days of ["1", "7", "30"]) {
    const b = new FakeEl("button");
    b.setAttribute("data-stats-days", days);
    statsTabs.append(b);
  }

  let currentPerYuan = 2;
  let currentPoints = [];
  const serverState = {
    accounts: [],
    activityLog: [],
  };
  const windowObj = {
    Tracker,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    JingheApp: {
      closeMenus() {},
      currentTool: () => "raids",
      getState: () => ({ dailyDate: "2026-11-20" }),
      currentServer: () => ({ serverId: "regular", ...serverState }),
      getMarket: () => ({
        getLatestSnapshot: () => (currentPerYuan > 0 ? { quotes: [{ perYuan: currentPerYuan }] } : null),
      }),
    },
  };
  const documentObj = {
    documentElement: { dataset: {} },
    getElementById: (id) => byIdMap.get(id) || null,
    querySelector: () => null,
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    addEventListener() {},
  };
  const fetchMock = async () => ({ ok: true, async json() { return { points: currentPoints, currency: "铸纹币" }; } });

  runInNewContext(featuresSource, {
    window: windowObj,
    document: documentObj,
    navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: fetchMock,
    Date,
    Number,
    Math,
    Map,
    Array,
    Object,
    String,
  });

  // 0) Countdown syncs to both desktop and mobile elements
  assert.ok(byIdMap.get("cycle-countdown").textContent.includes("距下次日切"));
  assert.equal(byIdMap.get("mobile-countdown").textContent, byIdMap.get("cycle-countdown").textContent);

  // 1) Daily trend empty & zero-bar tests
  const dailyChart = byIdMap.get("stats-daily-chart");
  byIdMap.get("open-stats").dispatch("click");
  assert.equal(dailyChart.classList.contains("is-empty"), true);
  assert.equal(dailyChart.textContent, "暂无每日记录。");

  // Activity older than recent 14 days while last 14 days are all 0 -> still empty
  serverState.activityLog = [
    { date: "2026-11-01", staminaDone: 3, raidClears: 4, byRaid: { "魔棋战局": 4 } },
    ...Array.from({ length: 14 }, (_, i) => ({
      date: `2026-11-${String(7 + i).padStart(2, "0")}`,
      staminaDone: 0,
      raidClears: 0,
      byRaid: {},
    })),
  ];
  statsTabs.dispatch("click", { target: statsTabs.children[2] }); // 30 days
  assert.equal(dailyChart.classList.contains("is-empty"), true);

  // Mix zero and non-zero days inside recent 14 -> clears .is-empty, 0-day gets .is-zero with no height%
  serverState.activityLog[serverState.activityLog.length - 1].raidClears = 5;
  statsTabs.dispatch("click", { target: statsTabs.children[1] }); // 7 days
  assert.equal(dailyChart.classList.contains("is-empty"), false);
  const bars = dailyChart.children.map((col) => col.children[0]);
  assert.equal(bars[0].classList.contains("is-zero"), true);
  assert.equal(bars[0].style.height, undefined);
  assert.equal(bars.at(-1).classList.contains("is-zero"), false);
  assert.equal(bars.at(-1).style.height, "100%");

  // 2) Market calculator presets & zero-rate guard
  currentPoints = [
    { date: "2026-11-18", perYuan: 2 },
    { date: "2026-11-19", perYuan: 2 },
  ];
  byIdMap.get("open-market-tools").dispatch("click");
  await new Promise(setImmediate);
  assert.equal(byIdMap.get("market-calc-coins").value, "100");
  assert.equal(byIdMap.get("market-calc-rmb").value, "50.00");
  assert.equal(presetBtns["100"].getAttribute("aria-pressed"), "true");

  presetsWrap.dispatch("click", { target: presetBtns["50"] });
  assert.equal(byIdMap.get("market-calc-coins").value, "50");
  assert.equal(byIdMap.get("market-calc-rmb").value, "25.00");
  assert.equal(presetBtns["50"].getAttribute("aria-pressed"), "true");
  assert.equal(presetBtns["100"].getAttribute("aria-pressed"), "false");

  feeTabs.dispatch("click", { target: fee5 });
  assert.match(byIdMap.get("market-calc-net").textContent, /23\.75/);

  currentPerYuan = 0;
  presetsWrap.dispatch("click", { target: presetBtns["10"] });
  assert.equal(byIdMap.get("market-calc-rmb").value, "");
  assert.equal(byIdMap.get("market-calc-net").textContent, "");

  // 3) Flat-line & invalid-point SVG safety + hit-target interaction
  const chartWrap = byIdMap.get("market-chart-wrap");
  const svg = chartWrap.children[0];
  assert.equal(svg.tagName, "SVG");
  const axisLabels = svg.querySelectorAll(".market-chart-axis-label");
  assert.equal(axisLabels.length, 1, "Flat series should render a single merged Y-axis label");
  const hits = svg.querySelectorAll(".market-chart-hit");
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.ok(Number.isFinite(Number(hit.getAttribute("cx"))));
    assert.ok(Number.isFinite(Number(hit.getAttribute("cy"))));
  }
  hits[1].dispatch("click");
  assert.match(chartWrap.children[2].textContent, /2026-11-19：1元 = 2\.0000 万铸纹币/);
  hits[0].dispatch("mouseenter");
  assert.match(chartWrap.children[2].textContent, /2026-11-18：1元 = 2\.0000 万铸纹币/);
  hits[1].dispatch("focus");
  assert.match(chartWrap.children[2].textContent, /2026-11-19：1元 = 2\.0000 万铸纹币/);
  let enterPrevented = false;
  hits[0].dispatch("keydown", { key: "Enter", preventDefault() { enterPrevented = true; } });
  assert.equal(enterPrevented, true);
  assert.match(chartWrap.children[2].textContent, /2026-11-18：1元 = 2\.0000 万铸纹币/);
  let spacePrevented = false;
  hits[1].dispatch("keydown", { key: " ", preventDefault() { spacePrevented = true; } });
  assert.equal(spacePrevented, true);
  assert.match(chartWrap.children[2].textContent, /2026-11-19：1元 = 2\.0000 万铸纹币/);

  // 4) Single-point + invalid points filtering & multi-point bounds
  currentPoints = [
    { date: "2026-11-17", perYuan: -3 },
    { date: "2026-11-18", perYuan: Number.NaN },
    { date: "2026-11-19", perYuan: 2.5 },
  ];
  byIdMap.get("market-chart-range").dispatch("click", { target: (() => {
    const b = new FakeEl("button");
    b.setAttribute("data-days", "30");
    return b;
  })() });
  await new Promise(setImmediate);
  const singleSvg = chartWrap.children[0];
  assert.equal(singleSvg.querySelectorAll(".market-chart-axis-label").length, 1);
  assert.equal(singleSvg.querySelectorAll(".market-chart-hit").length, 1);
  assert.match(chartWrap.children[2].textContent, /2026-11-19：1元 = 2\.5000 万铸纹币/);

  currentPoints = [
    { date: "2026-11-18", perYuan: 2.0 },
    { date: "2026-11-19", perYuan: 3.5 },
  ];
  byIdMap.get("open-market-tools").dispatch("click");
  await new Promise(setImmediate);
  const multiSvg = chartWrap.children[0];
  const multiLabels = multiSvg.querySelectorAll(".market-chart-axis-label");
  assert.equal(multiLabels.length, 2);
  assert.equal(multiLabels[0].textContent, "3.50");
  assert.equal(multiLabels[1].textContent, "2.00");
  for (const hit of multiSvg.querySelectorAll(".market-chart-hit")) {
    assert.ok(Number.isFinite(Number(hit.getAttribute("cx"))));
    assert.ok(Number.isFinite(Number(hit.getAttribute("cy"))));
  }
});

test("tracker and sync-merge handle character resistance, zone-shared grand anthem (max 7d), and per-role small anthem", () => {
  assert.equal(Tracker.ANTHEM_MAX_DAYS, 7);
  assert.equal(Tracker.ANTHEM_MAX_HOURS, 168);
  const now = Date.parse("2026-12-14T10:00:00Z");
  const grandExpiry = now + (5 * 24 + 12) * 3_600_000;
  const smallExpiry = now + 18 * 3_600_000;
  const expiredAt = now - 3_600_000;

  const base = Tracker.createAppState();
  base.dailyDate = "2026-12-14";
  const account = Tracker.createAccount("主号", "regular");
  account.zones[0].name = "惊奇乐园01服";
  account.zones[0].grandAnthemExpiresAt = grandExpiry;
  const c1 = Tracker.createCharacter("大号", base.servers.regular.activeRaids, 3);
  c1.resistance = 5400;
  c1.smallAnthemExpiresAt = smallExpiry;
  const c2 = Tracker.createCharacter("小号", base.servers.regular.activeRaids, 3);
  c2.resistance = 4200;
  account.zones[0].characters.push(c1, c2);
  const z2 = Tracker.createZone("惊奇乐园02服");
  const c3 = Tracker.createCharacter("二区号", base.servers.regular.activeRaids, 3);
  c3.smallAnthemExpiresAt = expiredAt;
  z2.characters.push(c3);
  account.zones.push(z2);
  base.servers.regular.accounts.push(account);

  const normalized = Tracker.normalizeAppState(base);
  const nz1 = normalized.servers.regular.accounts[0].zones[0];
  const nz2 = normalized.servers.regular.accounts[0].zones[1];
  assert.equal(nz1.grandAnthemExpiresAt, grandExpiry);
  assert.equal(nz2.grandAnthemExpiresAt, undefined);
  assert.equal(nz1.characters[0].resistance, 5400);
  assert.equal(nz1.characters[0].smallAnthemExpiresAt, smallExpiry);
  assert.equal(nz1.characters[1].resistance, 4200);
  assert.equal(nz1.characters[1].smallAnthemExpiresAt, undefined);

  // Grand anthem is shared across all roles in zone 1, but not zone 2; small anthem only applies to c1
  const a1 = Tracker.getCharacterAnthem(nz1, nz1.characters[0], now);
  const a2 = Tracker.getCharacterAnthem(nz1, nz1.characters[1], now);
  const a3 = Tracker.getCharacterAnthem(nz2, nz2.characters[0], now);
  assert.equal(a1.hasActive, true);
  assert.equal(a1.grand.shortText, "5天12时");
  assert.equal(a1.grand.detailText, "5天12时");
  assert.equal(a1.grand.expiringSoon, false);
  assert.equal(a1.small.expiringSoon, true);
  assert.equal(a1.small.shortText, "18时");
  assert.equal(a2.hasActive, true);
  assert.equal(a2.grand.active, true);
  assert.equal(a2.small, null);
  assert.equal(a3.hasActive, false);
  assert.equal(a3.grand, null);
  assert.equal(a3.small.expired, true);
  assert.equal(a3.small.shortText, "已过期");

  // Invalid resistance is dropped
  const bad = Tracker.normalizeCharacterProfile({ resistance: "-50" });
  assert.equal(bad.resistance, undefined);
  assert.equal(Tracker.normalizeCharacterProfile({ resistance: "5,280" }).resistance, 5280);

  // 3-way sync merge merges independent resistance and zone grand anthem edits cleanly
  const local = structuredClone(normalized);
  const remote = structuredClone(normalized);
  local.servers.regular.accounts[0].zones[0].characters[1].resistance = 4600;
  remote.servers.regular.accounts[0].zones[0].grandAnthemExpiresAt = grandExpiry + 30 * 86_400_000;
  const merged = SyncMerge.merge(normalized, local, remote);
  assert.equal(merged.conflicts.length, 0);
  assert.equal(merged.data.servers.regular.accounts[0].zones[0].characters[1].resistance, 4600);
  assert.equal(merged.data.servers.regular.accounts[0].zones[0].grandAnthemExpiresAt, grandExpiry + 30 * 86_400_000);
});

test("tracker and sync-merge handle dedicated character uid, legacy suffix parsing, and roster import", () => {
  // Explicit uid normalization preserves leading zeros and strips optional UID: prefix
  assert.equal(Tracker.normalizeCharacterUid("00123456"), "00123456");
  assert.equal(Tracker.normalizeCharacterUid("UID: 35074212"), "35074212");
  assert.equal(Tracker.normalizeCharacterUid("invalid@uid"), undefined);

  // Legacy suffix and dedicated uid identity resolution
  assert.deepEqual(Tracker.getCharacterIdentity({ name: "DD滴滴哒(35074212)" }), { name: "DD滴滴哒", uid: "35074212" });
  assert.deepEqual(Tracker.getCharacterIdentity({ name: "新角色", uid: "00998877" }), { name: "新角色", uid: "00998877" });

  // Roster text import supports UID and 抗魔 metadata fields
  const parsed = Tracker.parseRosterText("主号 | 一区 | 霜伶小号 | UID:00887766 | 抗魔:5800 | 等级:70", {});
  assert.equal(parsed[0].uid, "00887766");
  assert.equal(parsed[0].resistance, 5800);
  assert.equal(parsed[0].level, 70);

  const server = Tracker.createServerState("regular");
  const imported = Tracker.importRoster(server, parsed);
  const savedChar = imported.server.accounts[0].zones[0].characters[0];
  assert.equal(savedChar.name, "霜伶小号");
  assert.equal(savedChar.uid, "00887766");
  assert.equal(savedChar.resistance, 5800);

  // Sync merge handles independent uid and resistance edits without conflict
  const base = Tracker.createAppState();
  base.servers.regular = imported.server;
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.servers.regular.accounts[0].zones[0].characters[0].uid = "11223344";
  remote.servers.regular.accounts[0].zones[0].characters[0].resistance = 6100;
  const merged = SyncMerge.merge(base, local, remote);
  assert.equal(merged.conflicts.length, 0);
  assert.equal(merged.data.servers.regular.accounts[0].zones[0].characters[0].uid, "11223344");
  assert.equal(merged.data.servers.regular.accounts[0].zones[0].characters[0].resistance, 6100);
});
