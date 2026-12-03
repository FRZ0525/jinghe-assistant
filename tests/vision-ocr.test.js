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
    accounts: [{ name: "138******12" }],
    roles: [{ character: "星柚团子", level: 85, power: "23.5万", zone: "艾尔文1区" }],
    namedRaids: [{ raid: "魔棋战局" }],
    counts: [{ character: "星柚团子", raid: "魔棋战局", reading: "2/3" }],
    quotas: [{ raid: null, reading: "178/180" }, { raid: "金权蚀局", reading: "4/15" }],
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
          choices: [{ message: { content: JSON.stringify({ roles: [{ character: "测试角", level: 80 }] }) } }],
        });
      },
    }),
  });
  t.after(() => service.close());

  // Static allowlist still blocks vision-ocr.js
  assert.equal((await service.request("/vision-ocr.js")).status, 404);

  // Unauthenticated status
  const statusAnon = await service.request("/api/vision/status");
  assert.equal(statusAnon.status, 200);
  assert.deepEqual(await statusAnon.json(), { enabled: true, authenticated: false });

  // Rejects unauthenticated and wrong-origin recognize
  assert.equal((await service.request("/api/vision/recognize", {
    method: "POST", headers: { Origin: origin }, data: { image: sampleImage, kind: "roles", server: "regular" },
  })).status, 401);

  const cookie = await logIn(service);
  const statusAuth = await service.request("/api/vision/status", { cookie });
  assert.deepEqual(await statusAuth.json(), { enabled: true, authenticated: true });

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
    data: { image: sampleImage, kind: "roles", server: "regular", raidCatalog: ["魔棋战局"] },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ok.json(), {
    accounts: [],
    roles: [{ character: "测试角", level: 80 }],
    namedRaids: [],
    counts: [],
    quotas: [],
  });
  assert.equal(visionCalls.length, 1);

  // Rate limit kicks in after 20 requests (including the invalid-payload test above + 1 valid)
  for (let i = 2; i < 20; i += 1) {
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
