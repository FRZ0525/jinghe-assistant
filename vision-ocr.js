"use strict";

const Tracker = require("./tracker");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_TIMEOUT_MS = 45_000;
const VALID_KINDS = new Set(["roles", "raids", "servers", "account"]);
const VALID_SERVERS = new Set(["regular", "season"]);

class VisionOcrError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function buildEndpoint(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname))) {
    return null;
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  url.pathname = cleanPath.endsWith("/chat/completions") ? cleanPath : cleanPath + "/chat/completions";
  return url.toString();
}

function normalizeTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(120_000, Math.max(5_000, Math.floor(parsed)));
}

function cleanName(value, max = 40) {
  if (typeof value !== "string") return "";
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").slice(0, max);
}

function normalizeReading(value) {
  if (typeof value !== "string") return "";
  const match = value.normalize("NFKC").trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) return "";
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) ||
      denominator < 1 || numerator < 0 || numerator > denominator) {
    return "";
  }
  return numerator + "/" + denominator;
}

function extractMessageText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return "";
}

function parseModelJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new VisionOcrError(502, "AI 返回内容为空，请重试");
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  for (const candidate of [unfenced]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to brace extraction.
    }
  }
  const firstBrace = unfenced.indexOf("{");
  const lastBrace = unfenced.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to error.
    }
  }
  throw new VisionOcrError(502, "AI 返回内容无法解析，请重试或改用本地识别");
}

function normalizeVisionResult(parsed, { includeQuotas = false } = {}) {
  const accounts = [];
  const seenAccounts = new Set();
  for (const item of Array.isArray(parsed.accounts) ? parsed.accounts : []) {
    const name = cleanName(typeof item === "string" ? item : item?.name);
    const key = name.toLocaleLowerCase();
    if (!name || seenAccounts.has(key)) continue;
    seenAccounts.add(key);
    accounts.push({ name });
  }

  const roles = [];
  const seenRoles = new Set();
  for (const item of Array.isArray(parsed.roles) ? parsed.roles : []) {
    const character = cleanName(item?.character ?? item?.name);
    if (!character) continue;
    const zone = cleanName(item?.zone ?? item?.server);
    const key = (zone + "\0" + character).toLocaleLowerCase();
    if (seenRoles.has(key)) continue;
    seenRoles.add(key);
    const profile = Tracker.normalizeCharacterProfile(item || {});
    roles.push({
      character,
      ...profile,
      ...(zone ? { zone } : {}),
    });
  }

  const namedRaids = [];
  const seenRaids = new Set();
  for (const item of Array.isArray(parsed.raids) ? parsed.raids : []) {
    const raid = cleanName(typeof item === "string" ? item : item?.raid ?? item?.name);
    const key = raid.toLocaleLowerCase();
    if (!raid || seenRaids.has(key)) continue;
    seenRaids.add(key);
    namedRaids.push({ raid });
  }

  const counts = [];
  const seenCounts = new Set();
  for (const item of Array.isArray(parsed.counts) ? parsed.counts : []) {
    const character = cleanName(item?.character);
    const raid = cleanName(item?.raid);
    const reading = normalizeReading(item?.reading);
    if (!character || !raid || !reading) continue;
    const key = [character, raid, reading].map((s) => s.toLocaleLowerCase()).join("\0");
    if (seenCounts.has(key)) continue;
    seenCounts.add(key);
    counts.push({ character, raid, reading });
  }

  const quotas = [];
  if (includeQuotas) {
    const seenQuotas = new Set();
    for (const item of Array.isArray(parsed.quotas) ? parsed.quotas : []) {
      const reading = normalizeReading(item?.reading);
      if (!reading) continue;
      const rawRaid = item?.raid === null || item?.raid === undefined ? "" : cleanName(String(item.raid));
      const raid = !rawRaid || /^(?:总计|团本总奖励次数)$/u.test(rawRaid) ? null : rawRaid;
      const key = (raid === null ? "\0total" : raid.toLocaleLowerCase()) + "\0" + reading;
      if (seenQuotas.has(key)) continue;
      seenQuotas.add(key);
      quotas.push({ raid, reading });
    }
  }

  return {
    accounts,
    roles,
    namedRaids,
    counts,
    quotas,
  };
}

function buildPrompt({ kind, server, raidCatalog }) {
  const serverLabel = server === "season" ? "赛季服" : "常规服";
  const catalogList = (Array.isArray(raidCatalog) ? raidCatalog : [])
    .map((name) => cleanName(name))
    .filter(Boolean)
    .slice(0, 40);
  const kindHints = {
    roles: "这是一张《晶核》游戏「角色选择」或角色信息截图。重点提取所有角色名（character）、等级（level）、战力（power，保留数字或万/亿后缀）、区服（zone，若图中有展示）。",
    raids: "这是一张《晶核》游戏「团本挑战统计」截图。重点提取每个角色在各个团本的次数读数（counts，格式 X/Y，原样保留截图中的数字）。如果顶部或底部有账号团本总奖励次数或单团本账号额度（如 180/180、4/15），也填入 quotas（总计的 raid 填 null）。",
    servers: "这是一张《晶核》游戏「服务器列表」截图。重点提取每个区服（zone）以及该区服下的角色名（character）到 roles。",
    account: "这是一张《晶核》游戏「账号登录/用户中心」截图。重点提取账号名或脱敏手机号（accounts）。",
  };
  const catalogNote = catalogList.length
    ? `\n已知当前服团本目录参考：${catalogList.join("、")}。团本名请尽量对齐上述名称。`
    : "";

  return [
    `你是《晶核》（Crystal of Atlan）游戏截图数据提取助手。当前目标是「${serverLabel}」。`,
    kindHints[kind] || kindHints.roles,
    catalogNote,
    "严格只输出一个 JSON 对象，不要附加任何解释或多余文字，字段结构如下：",
    '{"accounts":[{"name":"账号名"}],"roles":[{"character":"角色名","level":85,"power":"23.5万","zone":"区服名"}],"raids":["团本名"],"counts":[{"character":"角色名","raid":"团本名","reading":"3/5"}],"quotas":[{"raid":null,"reading":"180/180"}]}',
    "规则：",
    "1. 只输出截图中清晰可见的字段；未知的可选字段省略，不要猜测或编造数字。",
    "2. 没有对应数据的数组请返回空数组 []。",
    "3. reading 必须严格为 X/Y 格式，原样保留截图显示的分子和分母。",
  ].filter(Boolean).join("\n");
}

function createVisionOcr({
  baseUrl = process.env.JINGHE_VISION_BASE_URL,
  apiKey = process.env.JINGHE_VISION_API_KEY,
  model = process.env.JINGHE_VISION_MODEL,
  timeoutMs = process.env.JINGHE_VISION_TIMEOUT_MS,
  fetch = globalThis.fetch,
} = {}) {
  const endpoint = buildEndpoint(baseUrl);
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const modelName = typeof model === "string" ? model.trim() : "";
  const timeout = normalizeTimeout(timeoutMs);
  const enabled = Boolean(endpoint && key && modelName);

  async function postCompletion(body) {
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new VisionOcrError(504, "AI 识别超时，请重试或改用本地识别");
      }
      throw new VisionOcrError(502, "无法连接 AI 视觉接口，请检查网络或接口地址");
    }
    return response;
  }

  async function recognize({ image, kind = "roles", server = "regular", raidCatalog = [] }) {
    if (!enabled) {
      throw new VisionOcrError(503, "服务端尚未配置 AI 视觉识别接口");
    }
    if (!VALID_KINDS.has(kind)) throw new VisionOcrError(400, "不支持的截图类型");
    if (!VALID_SERVERS.has(server)) throw new VisionOcrError(400, "不支持的游戏服类型");

    const prompt = buildPrompt({ kind, server, raidCatalog });
    const basePayload = {
      model: modelName,
      temperature: 0,
      messages: [
        { role: "system", content: prompt },
        {
          role: "user",
          content: [
            { type: "text", text: "请提取这张截图中的结构化数据并按 JSON 返回。" },
            { type: "image_url", image_url: { url: image } },
          ],
        },
      ],
    };

    let response = await postCompletion({ ...basePayload, response_format: { type: "json_object" } });
    if (response.status === 400) {
      const errorText = await response.text().catch(() => "");
      if (!errorText || /response_format|json_object/i.test(errorText)) {
        response = await postCompletion(basePayload);
      } else {
        throw new VisionOcrError(502, "AI 视觉接口拒绝了请求（HTTP 400）");
      }
    }

    if (response.status === 401 || response.status === 403) {
      throw new VisionOcrError(502, "AI 视觉接口鉴权失败，请检查服务端 API Key 配置");
    }
    if (response.status === 429) {
      throw new VisionOcrError(429, "AI 视觉接口请求过于频繁，请稍后重试");
    }
    if (!response.ok) {
      throw new VisionOcrError(502, "AI 视觉接口返回异常（HTTP " + response.status + "）");
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new VisionOcrError(502, "AI 视觉接口返回了无效的 JSON");
    }

    const parsed = parseModelJson(extractMessageText(payload));
    return normalizeVisionResult(parsed, { includeQuotas: server === "regular" });
  }

  return {
    enabled,
    recognize,
  };
}

module.exports = {
  createVisionOcr,
  VisionOcrError,
  normalizeVisionResult,
};
