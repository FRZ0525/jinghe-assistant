"use strict";

const assert = require("node:assert/strict");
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
