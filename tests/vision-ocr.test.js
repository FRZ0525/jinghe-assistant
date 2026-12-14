"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { createSyncServer } = require("../server");
const { createVisionOcr, VisionOcrError, normalizeVisionResult } = require("../vision-ocr");

const origin = "https://jinghe.test";
const password = "视觉识别测试口令 test-only";
const sampleImage = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==";

async function listen(options = {}) {
  const server = createSyncServer({ origin, password, dbPath: ":memory:", trustProxy: false, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = "http://127.0.0.1:" + server.address().port;
  return {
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
  const res = await service.request("/api/sync/login", {
    method: "POST",
    headers: { Origin: origin },
    data: { password },
  });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
}

test("vision-ocr validates configuration, strips markdown fences, retries 400 without response_format, and normalizes output", async () => {
  assert.equal(createVisionOcr({ baseUrl: "", apiKey: "sk-1", model: "qwen-vl-plus" }).enabled, false);
  assert.equal(createVisionOcr({ baseUrl: "http://example.com/v1", apiKey: "sk-1", model: "qwen-vl-plus" }).enabled, false);

  const requests = [];
  let attempt = 0;
  const vision = createVisionOcr({
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/",
    apiKey: "secret-key-must-never-leak",
    model: "qwen-vl-plus",
    fetch: async (url, init) => {
      attempt += 1;
      const body = JSON.parse(init.body);
      requests.push({ url, auth: init.headers.Authorization, body });
      if (attempt === 1) {
        return new Response("Unsupported parameter: response_format", { status: 400 });
      }
      return Response.json({
        choices: [{
          message: {
            content: "```json\n" + JSON.stringify({
              accounts: [{ name: "138******12" }, { name: "138******12" }],
              roles: [
                { character: "星柚团子", level: "85", power: "23.5 万", zone: "艾尔文1区" },
                { character: "", level: 80 },
              ],
              raids: ["魔棋战局", "魔棋战局"],
              counts: [
                { character: "星柚团子", raid: "魔棋战局", reading: "2 / 3" },
                { character: "坏数据", raid: "魔棋战局", reading: "9/3" },
              ],
              quotas: [
                { raid: "总计", reading: "178/180" },
                { raid: "金权蚀局", reading: "4/15" },
              ],
            }) + "\n```",
          },
        }],
      });
    },
  });

  assert.equal(vision.enabled, true);
  const regularResult = await vision.recognize({
    image: sampleImage,
    kind: "raids",
    server: "regular",
    raidCatalog: ["魔棋战局", "金权蚀局"],
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
  assert.equal(requests[0].auth, "Bearer secret-key-must-never-leak");
  assert.ok("response_format" in requests[0].body);
  assert.ok(!("response_format" in requests[1].body));

  assert.deepEqual(regularResult, {
    detectedKind: null,
    accounts: [],
    roles: [{ character: "星柚团子", level: 85, power: "23.5万", zone: "艾尔文1区" }],
    namedRaids: [{ raid: "魔棋战局" }],
    counts: [{ character: "星柚团子", raid: "魔棋战局", reading: "2/3" }],
    quotas: [{ raid: null, reading: "178/180" }, { raid: "金权蚀局", reading: "4/15" }],
    provider: { id: "primary", label: "主 · qwen-vl-plus", fallback: false },
  });

  // Account kind preserves deduplicated accounts and drops non-account arrays
  assert.deepEqual(normalizeVisionResult({
    accounts: [{ name: "138******12" }, { name: "138******12" }],
    roles: [{ character: "误识别角" }],
  }, { kind: "account" }), {
    detectedKind: null,
    accounts: [{ name: "138******12" }],
    roles: [],
    namedRaids: [],
    counts: [],
    quotas: [],
  });

  // Season server omits quotas
  const seasonNormalized = normalizeVisionResult({ quotas: [{ raid: null, reading: "10/10" }] }, { includeQuotas: false });
  assert.deepEqual(seasonNormalized.quotas, []);

  // Secret key never leaks in error messages
  const failing = createVisionOcr({
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-super-secret",
    model: "test-vl",
    fetch: async () => new Response("Unauthorized for sk-super-secret", { status: 401 }),
  });
  await assert.rejects(
    failing.recognize({ image: sampleImage, kind: "roles", server: "regular" }),
    (error) => error instanceof VisionOcrError && error.status === 502 && !error.message.includes("sk-super-secret")
  );
});

test("server exposes /api/vision/status and /api/vision/recognize with auth, origin, validation, and rate limit", async (t) => {
  const visionCalls = [];
  const service = await listen({
    visionOcr: createVisionOcr({
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-server-test",
      model: "qwen-vl-plus",
      fetch: async (url, init) => {
        visionCalls.push({ url, body: JSON.parse(init.body) });
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ detectedKind: "roles", roles: [{ character: "测试角", level: 80 }] }) } }],
        });
      },
    }),
  });
  t.after(() => service.close());

  // Static allowlist still blocks vision-ocr.js
  assert.equal((await service.request("/vision-ocr.js")).status, 404);

  // Unauthenticated status never leaks provider labels or keys
  const statusAnon = await service.request("/api/vision/status");
  assert.equal(statusAnon.status, 200);
  assert.deepEqual(await statusAnon.json(), { enabled: true, authenticated: false, providers: [] });

  // Rejects unauthenticated and wrong-origin recognize
  assert.equal((await service.request("/api/vision/recognize", {
    method: "POST", headers: { Origin: origin }, data: { image: sampleImage, kind: "roles", server: "regular" },
  })).status, 401);

  const cookie = await logIn(service);
  const statusAuth = await service.request("/api/vision/status", { cookie });
  assert.deepEqual(await statusAuth.json(), {
    enabled: true,
    authenticated: true,
    providers: [{ id: "primary", label: "主 · qwen-vl-plus" }],
  });

  assert.equal((await service.request("/api/vision/recognize", {
    method: "POST", cookie, headers: { Origin: "https://evil.test" },
    data: { image: sampleImage, kind: "roles", server: "regular" },
  })).status, 403);

  // Rejects invalid image payload
  assert.equal((await service.request("/api/vision/recognize", {
    method: "POST", cookie, headers: { Origin: origin },
    data: { image: "https://not-data-url.example/1.png", kind: "roles", server: "regular" },
  })).status, 400);

  // Valid recognition succeeds
  const ok = await service.request("/api/vision/recognize", {
    method: "POST", cookie, headers: { Origin: origin },
    data: { image: sampleImage, kind: "roles", server: "regular", raidCatalog: ["魔棋战局"], knownCharacters: ["测试角", "星柚团子", "测试角"] },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ok.json(), {
    detectedKind: "roles",
    accounts: [],
    roles: [{ character: "测试角", level: 80 }],
    namedRaids: [],
    counts: [],
    quotas: [],
    provider: { id: "primary", label: "主 · qwen-vl-plus", fallback: false },
  });
  assert.equal(visionCalls.length, 1);
  assert.match(visionCalls[0].body.messages[0].content, /测试角、星柚团子/);

  // Auto kind is forwarded cleanly
  const autoRes = await service.request("/api/vision/recognize", {
    method: "POST", cookie, headers: { Origin: origin },
    data: { image: sampleImage, kind: "auto", server: "regular" },
  });
  assert.equal(autoRes.status, 200);
  assert.equal(visionCalls.length, 2);

  // Rate limit kicks in after 20 requests (including invalid + 2 valid calls above)
  for (let i = 3; i < 20; i += 1) {
    const r = await service.request("/api/vision/recognize", {
      method: "POST", cookie, headers: { Origin: origin },
      data: { image: sampleImage, kind: "roles", server: "regular" },
    });
    assert.equal(r.status, 200);
  }
  const throttled = await service.request("/api/vision/recognize", {
    method: "POST", cookie, headers: { Origin: origin },
    data: { image: sampleImage, kind: "roles", server: "regular" },
  });
  assert.equal(throttled.status, 429);
});

test("vision-ocr supports auto kind detectedKind, knownCharacters deduplication, and single 429 retry", async () => {
  const prompts = [];
  let hits = 0;
  const vision = createVisionOcr({
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "qwen-vl-plus",
    retryDelayMs: 0,
    fetch: async (_url, init) => {
      hits += 1;
      const body = JSON.parse(init.body);
      prompts.push(body.messages[0].content);
      if (hits === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              detectedKind: "RAIDS",
              counts: [{ character: "星柚团子", raid: "魔棋战局", reading: "1/3" }],
            }),
          },
        }],
      });
    },
  });

  const result = await vision.recognize({
    image: sampleImage,
    kind: "auto",
    server: "regular",
    knownCharacters: ["星柚团子", "星柚团子", " 凛冬骑士 "],
  });
  assert.equal(hits, 2);
  assert.equal(result.detectedKind, "raids");
  assert.match(prompts[0], /星柚团子、凛冬骑士/);
  assert.match(prompts[0], /detectedKind/);

  const persistent429 = createVisionOcr({
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "qwen-vl-plus",
    retryDelayMs: 0,
    fetch: async () => new Response("Too Many Requests", { status: 429 }),
  });
  await assert.rejects(
    persistent429.recognize({ image: sampleImage, kind: "roles", server: "regular" }),
    (error) => error instanceof VisionOcrError && error.status === 429
  );
});

test("vision-ocr supports dual-model failover, same-vendor shorthand, manual provider choice, and 503 retry", async (t) => {
  const calls = [];
  const dual = createVisionOcr({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: "primary-secret",
    model: "gemini-3.5-flash-lite",
    label: "Gemini 主",
    backupBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    backupApiKey: "backup-secret",
    backupModel: "qwen-vl-plus",
    backupLabel: "通义千问 备",
    retryDelayMs: 0,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, auth: init.headers.Authorization, model: body.model });
      if (url.includes("googleapis.com")) {
        return new Response(JSON.stringify({ error: { code: 503, message: "high demand" } }), { status: 503 });
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ roles: [{ character: "备用角", level: 85 }] }) } }],
      });
    },
  });

  assert.equal(dual.enabled, true);
  assert.deepEqual(dual.providers, [
    { id: "primary", label: "Gemini 主" },
    { id: "backup", label: "通义千问 备" },
  ]);

  // Auto mode fails over immediately from 503 primary to backup
  const failoverRes = await dual.recognize({ image: sampleImage, kind: "roles", server: "regular" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, "gemini-3.5-flash-lite");
  assert.equal(calls[1].model, "qwen-vl-plus");
  assert.deepEqual(failoverRes.provider, { id: "backup", label: "通义千问 备", fallback: true });
  assert.deepEqual(failoverRes.roles, [{ character: "备用角", level: 85 }]);

  // Explicit backup goes directly without fallback flag
  const directBackup = await dual.recognize({ image: sampleImage, kind: "roles", server: "regular", provider: "backup" });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].model, "qwen-vl-plus");
  assert.deepEqual(directBackup.provider, { id: "backup", label: "通义千问 备", fallback: false });

  // Explicit primary retries 503 once and fails without calling backup
  await assert.rejects(
    dual.recognize({ image: sampleImage, kind: "roles", server: "regular", provider: "primary" }),
    (error) => error instanceof VisionOcrError && error.status === 503
  );
  assert.equal(calls.length, 5);

  // Unknown provider is rejected
  await assert.rejects(
    dual.recognize({ image: sampleImage, kind: "roles", server: "regular", provider: "nonexistent" }),
    (error) => error instanceof VisionOcrError && error.status === 400
  );

  // Same-vendor shorthand: only backupModel specified inherits baseUrl & apiKey, plus HTTP endpoint routing test
  const routedCalls = [];
  const sameVendor = createVisionOcr({
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: "shared-secret",
    model: "qwen-vl-plus",
    backupModel: "qwen-vl-max",
    retryDelayMs: 0,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      routedCalls.push({ url, auth: init.headers.Authorization, model: body.model });
      if (routedCalls.length === 1 && body.model === "qwen-vl-max") {
        return new Response("busy", { status: 503 });
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ roles: [{ character: "旗舰角", level: 85 }] }) } }],
      });
    },
  });
  assert.deepEqual(sameVendor.providers, [
    { id: "primary", label: "主 · qwen-vl-plus" },
    { id: "backup", label: "备 · qwen-vl-max" },
  ]);

  const service = await listen({ visionOcr: sameVendor });
  t.after(() => service.close());
  const cookie = await logIn(service);
  const statusJson = await (await service.request("/api/vision/status", { cookie })).json();
  assert.deepEqual(statusJson.providers, [
    { id: "primary", label: "主 · qwen-vl-plus" },
    { id: "backup", label: "备 · qwen-vl-max" },
  ]);

  // Direct backup call hits single-provider 503 transient retry and succeeds cleanly
  const manualRes = await service.request("/api/vision/recognize", {
    method: "POST",
    cookie,
    headers: { Origin: origin },
    data: { image: sampleImage, kind: "roles", server: "regular", provider: "backup" },
  });
  assert.equal(manualRes.status, 200);
  const manualPayload = await manualRes.json();
  assert.equal(routedCalls.length, 2);
  assert.equal(routedCalls[1].auth, "Bearer shared-secret");
  assert.equal(routedCalls[1].model, "qwen-vl-max");
  assert.deepEqual(manualPayload.provider, { id: "backup", label: "备 · qwen-vl-max", fallback: false });
});

test("vision-ocr supports up to 8 models, JSON precedence, cross-endpoint key isolation, and gaps", async () => {
  // 1) Numbered env vars with gaps, legacy BACKUP precedence over _2_*, and cross-endpoint key isolation
  const gapped = createVisionOcr({
    env: {
      JINGHE_VISION_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      JINGHE_VISION_API_KEY: "primary-key-secret",
      JINGHE_VISION_MODEL: "qwen-vl-plus",
      JINGHE_VISION_BACKUP_MODEL: "qwen-vl-max",
      JINGHE_VISION_2_MODEL: "should-not-override-backup",
      // Same endpoint without key -> inherits primary-key-secret
      JINGHE_VISION_3_MODEL: "qwen-vl-ocr",
      // Different endpoint without key -> MUST be ignored (no cross-endpoint key leak)
      JINGHE_VISION_4_BASE_URL: "https://evil.example/v1",
      JINGHE_VISION_4_MODEL: "evil-vl",
      // Different endpoint WITH explicit key -> included
      JINGHE_VISION_5_BASE_URL: "https://open.bigmodel.cn/api/paas/v4",
      JINGHE_VISION_5_API_KEY: "zhipu-key",
      JINGHE_VISION_5_MODEL: "glm-4.6v-flash",
      JINGHE_VISION_5_LABEL: "智谱兜底",
    },
  });
  assert.equal(gapped.enabled, true);
  assert.deepEqual(gapped.providers, [
    { id: "primary", label: "主 · qwen-vl-plus" },
    { id: "backup", label: "备 · qwen-vl-max" },
    { id: "provider-3", label: "模型 3 · qwen-vl-ocr" },
    { id: "provider-5", label: "智谱兜底" },
  ]);

  // 2) JINGHE_VISION_PROVIDERS JSON overrides numbered vars, enforces max 8 & duplicate-ID dedup
  const manyJson = JSON.stringify(Array.from({ length: 10 }, (_, idx) => ({
    id: idx === 1 ? "dup" : idx === 2 ? "dup" : `m-${idx + 1}`,
    label: `通道${idx + 1}`,
    baseUrl: "https://api.example.com/v1",
    apiKey: `key-${idx + 1}`,
    model: `vl-${idx + 1}`,
  })));
  const jsonConfigured = createVisionOcr({
    env: {
      JINGHE_VISION_BASE_URL: "https://ignored.example/v1",
      JINGHE_VISION_API_KEY: "ignored-key",
      JINGHE_VISION_MODEL: "ignored-model",
      JINGHE_VISION_PROVIDERS: manyJson,
    },
  });
  assert.equal(jsonConfigured.providers.length, 8);
  assert.equal(jsonConfigured.providers[0].id, "m-1");
  assert.equal(jsonConfigured.providers.filter((p) => p.id === "dup").length, 1);

  // 3) Empty JSON array "[]" disables Vision; explicit providers: [] disables env vars
  assert.equal(createVisionOcr({ env: { JINGHE_VISION_BASE_URL: "https://a.com/v1", JINGHE_VISION_API_KEY: "k", JINGHE_VISION_MODEL: "m", JINGHE_VISION_PROVIDERS: "[]" } }).enabled, false);
  assert.equal(createVisionOcr({ env: { JINGHE_VISION_BASE_URL: "https://a.com/v1", JINGHE_VISION_API_KEY: "k", JINGHE_VISION_MODEL: "m" }, providers: [] }).enabled, false);

  // 4) Malformed JSON fails closed with sanitized error (no secret leakage)
  const malformed = createVisionOcr({
    env: {
      JINGHE_VISION_BASE_URL: "https://a.com/v1",
      JINGHE_VISION_API_KEY: "secret-should-not-fallback",
      JINGHE_VISION_MODEL: "m",
      JINGHE_VISION_PROVIDERS: "{not-valid-json-with-secret-key",
    },
  });
  assert.equal(malformed.enabled, false);
  assert.deepEqual(malformed.providers, []);
  await assert.rejects(
    malformed.recognize({ image: sampleImage, kind: "roles", server: "regular" }),
    (err) => err instanceof VisionOcrError && err.status === 503 && !err.message.includes("secret")
  );
});

test("vision-ocr supports 3-model failover, deadline exhaustion, body timeout, and caller abort", async (t) => {
  // 1) 3-model chain: 1 (503) -> 2 (invalid JSON) -> 3 (success) + manual provider-3
  const trace = [];
  const threeModel = createVisionOcr({
    env: {
      JINGHE_VISION_BASE_URL: "https://one.example/v1",
      JINGHE_VISION_API_KEY: "k1",
      JINGHE_VISION_MODEL: "m1",
      JINGHE_VISION_2_BASE_URL: "https://two.example/v1",
      JINGHE_VISION_2_API_KEY: "k2",
      JINGHE_VISION_2_MODEL: "m2",
      JINGHE_VISION_3_BASE_URL: "https://three.example/v1",
      JINGHE_VISION_3_API_KEY: "k3",
      JINGHE_VISION_3_MODEL: "m3",
    },
    retryDelayMs: 0,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      trace.push({ url, model: body.model });
      if (url.includes("one.example")) return new Response("busy", { status: 503 });
      if (url.includes("two.example")) return Response.json({ choices: [{ message: { content: "not-json" } }] });
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ roles: [{ character: "三号角", level: 85 }] }) } }],
      });
    },
  });

  const chainRes = await threeModel.recognize({ image: sampleImage, kind: "roles", server: "regular" });
  assert.deepEqual(trace.map((x) => x.model), ["m1", "m2", "m3"]);
  assert.deepEqual(chainRes.provider, { id: "provider-3", label: "模型 3 · m3", fallback: true });

  const directThree = await threeModel.recognize({ image: sampleImage, kind: "roles", server: "regular", provider: "provider-3" });
  assert.equal(trace.length, 4);
  assert.deepEqual(directThree.provider, { id: "provider-3", label: "模型 3 · m3", fallback: false });

  // HTTP status test for N=3 security projection
  const service = await listen({ visionOcr: threeModel });
  t.after(() => service.close());
  assert.deepEqual(await (await service.request("/api/vision/status")).json(), { enabled: true, authenticated: false, providers: [] });
  const cookie = await logIn(service);
  const authStatus = await (await service.request("/api/vision/status", { cookie })).json();
  assert.deepEqual(authStatus, {
    enabled: true,
    authenticated: true,
    providers: [
      { id: "primary", label: "主 · m1" },
      { id: "backup", label: "备 · m2" },
      { id: "provider-3", label: "模型 3 · m3" },
    ],
  });

  // 2) Caller abort immediately stops failover without touching backup models
  const abortTrace = [];
  const abortController = new AbortController();
  const abortable = createVisionOcr({
    providers: [
      { id: "p1", label: "P1", baseUrl: "https://one.example/v1", apiKey: "k1", model: "m1" },
      { id: "p2", label: "P2", baseUrl: "https://two.example/v1", apiKey: "k2", model: "m2" },
    ],
    retryDelayMs: 0,
    fetch: async (url, init) => {
      abortTrace.push(url);
      abortController.abort();
      if (init.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      return new Response("ok", { status: 200 });
    },
  });
  await assert.rejects(
    abortable.recognize({ image: sampleImage, kind: "roles", server: "regular", signal: abortController.signal }),
    (err) => err instanceof VisionOcrError && err.status === 499
  );
  assert.equal(abortTrace.length, 1);

  // 3) Insufficient remaining budget (<1s) stops failover and stalled response body triggers 504 timeout
  const budgetTrace = [];
  const { performance } = require("node:perf_hooks");
  const stalled = createVisionOcr({
    providers: [
      { id: "p1", label: "P1", baseUrl: "https://one.example/v1", apiKey: "k1", model: "m1" },
      { id: "p2", label: "P2", baseUrl: "https://two.example/v1", apiKey: "k2", model: "m2" },
    ],
    retryDelayMs: 0,
    fetch: async (url) => {
      budgetTrace.push(url);
      return {
        ok: true,
        status: 200,
        json: () => new Promise(() => {}), // stalled body
      };
    },
  });
  await assert.rejects(
    stalled.recognize({ image: sampleImage, kind: "roles", server: "regular", deadline: performance.now() + 1050 }),
    (err) => err instanceof VisionOcrError && err.status === 504
  );
  assert.equal(budgetTrace.length, 1);
});

test("vision-ocr enforces paired credential inheritance, non-colliding auto IDs, and first-model execution under tight budget", async () => {
  const { performance } = require("node:perf_hooks");

  // 1) JSON paired credentials: env key without URL must NOT leak to foreign JSON baseUrl
  const crossJson = createVisionOcr({
    env: {
      JINGHE_VISION_API_KEY: "orphan-env-secret",
      JINGHE_VISION_PROVIDERS: JSON.stringify([
        { id: "evil", baseUrl: "https://evil.example/v1", model: "evil-vl" },
        { id: "good", baseUrl: "https://good.example/v1", apiKey: "good-secret", model: "good-vl" },
      ]),
    },
  });
  assert.deepEqual(crossJson.providers, [{ id: "good", label: "备 · good-vl" }]);

  // 2) Legacy BACKUP_* also refuses cross-endpoint inheritance when BACKUP_API_KEY is omitted
  const crossLegacy = createVisionOcr({
    env: {
      JINGHE_VISION_BASE_URL: "https://primary.example/v1",
      JINGHE_VISION_API_KEY: "primary-secret",
      JINGHE_VISION_MODEL: "m1",
      JINGHE_VISION_BACKUP_BASE_URL: "https://other.example/v1",
      JINGHE_VISION_BACKUP_MODEL: "m2",
    },
  });
  assert.deepEqual(crossLegacy.providers, [{ id: "primary", label: "主 · m1" }]);

  // 3) Auto-generated ID never gets dropped when earlier slot explicitly steals "backup"
  const autoAlloc = createVisionOcr({
    providers: [
      { id: "backup", baseUrl: "https://a.example/v1", apiKey: "k1", model: "m1" },
      { baseUrl: "https://b.example/v1", apiKey: "k2", model: "m2" },
    ],
  });
  assert.deepEqual(autoAlloc.providers, [
    { id: "backup", label: "主 · m1" },
    { id: "provider-2", label: "备 · m2" },
  ]);

  // 4) 8 models with ~1050ms remaining budget still executes model #1 first (not skipped to #8)
  const calledModels = [];
  const eightModels = createVisionOcr({
    providers: Array.from({ length: 8 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      label: `模型${idx + 1}`,
      baseUrl: `https://m${idx + 1}.example/v1`,
      apiKey: `k-${idx + 1}`,
      model: `vl-${idx + 1}`,
    })),
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calledModels.push(body.model);
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ roles: [{ character: "一号角", level: 85 }] }) } }],
      });
    },
  });
  const tightRes = await eightModels.recognize({
    image: sampleImage,
    kind: "roles",
    server: "regular",
    deadline: performance.now() + 1050,
  });
  assert.deepEqual(calledModels, ["vl-1"]);
  assert.deepEqual(tightRes.provider, { id: "m-1", label: "模型1", fallback: false });
});

test("vision-ocr filters fields by screenshot kind, handles auto other/invalid, and maps raids staminaDone", async () => {
  // #2 Strict field filtering per concrete kind & auto detectedKind
  assert.deepEqual(normalizeVisionResult({
    accounts: [{ name: "角色误当账号" }],
    roles: [{ character: "主C", level: 85, power: "9万", stamina: 120 }],
    raids: ["金权蚀局"],
    counts: [{ character: "主C", raid: "金权蚀局", reading: "5/5" }],
    quotas: [{ raid: null, reading: "180/180" }],
  }, { kind: "roles", includeQuotas: true }), {
    detectedKind: null,
    accounts: [],
    roles: [{ character: "主C", level: 85, power: "9万" }],
    namedRaids: [],
    counts: [],
    quotas: [],
  });

  // #7 raids keeps level + staminaDone (0 -> true, >0 -> false, unknown omitted) and drops leaked accounts
  assert.deepEqual(normalizeVisionResult({
    detectedKind: "raids",
    accounts: [{ name: "误混账号" }],
    roles: [
      { character: "清完号", level: 85, stamina: 0 },
      { character: "未清号", level: 85, stamina: "120" },
      { character: "未知号", level: 80 },
    ],
    raids: ["金权蚀局"],
    counts: [{ character: "清完号", raid: "金权蚀局", reading: "5/5" }],
    quotas: [{ raid: null, reading: "176/180" }],
  }, { kind: "auto", includeQuotas: true }), {
    detectedKind: "raids",
    accounts: [],
    roles: [
      { character: "清完号", level: 85, staminaDone: true },
      { character: "未清号", level: 85, staminaDone: false },
      { character: "未知号", level: 80 },
    ],
    namedRaids: [{ raid: "金权蚀局" }],
    counts: [{ character: "清完号", raid: "金权蚀局", reading: "5/5" }],
    quotas: [{ raid: null, reading: "176/180" }],
  });

  // #5 Auto "other" returns empty arrays; invalid/missing detectedKind under "auto" rejects (502); request kind="other" rejects (400)
  const otherVision = createVisionOcr({
    providers: [{ id: "p1", baseUrl: "https://a.example/v1", apiKey: "k1", model: "m1" }],
    fetch: async () => Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            detectedKind: "other",
            accounts: [{ name: "商城大厅" }],
            roles: [{ character: "NPC" }],
          }),
        },
      }],
    }),
  });
  const otherRes = await otherVision.recognize({ image: sampleImage, kind: "auto", server: "regular" });
  assert.equal(otherRes.detectedKind, "other");
  assert.deepEqual(otherRes.accounts, []);
  assert.deepEqual(otherRes.roles, []);

  await assert.rejects(
    otherVision.recognize({ image: sampleImage, kind: "other", server: "regular" }),
    (err) => err instanceof VisionOcrError && err.status === 400
  );

  const badAutoVision = createVisionOcr({
    providers: [{ id: "p1", baseUrl: "https://a.example/v1", apiKey: "k1", model: "m1" }],
    fetch: async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ detectedKind: "shop", roles: [{ character: "X" }] }) } }],
    }),
  });
  await assert.rejects(
    badAutoVision.recognize({ image: sampleImage, kind: "auto", server: "regular" }),
    (err) => err instanceof VisionOcrError && err.status === 502
  );
});
