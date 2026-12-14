"use strict";

const { performance } = require("node:perf_hooks");
const Tracker = require("./tracker");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 110_000;
const MAX_TOTAL_TIMEOUT_MS = 120_000;
const MIN_STAGE_TIMEOUT_MS = 1_000;
const MAX_PROVIDERS = 8;
const VALID_KINDS = new Set(["roles", "raids", "servers", "account"]);
const REQUEST_KINDS = new Set([...VALID_KINDS, "auto"]);
const DETECTED_KINDS = new Set([...VALID_KINDS, "other"]);

function normalizeKind(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return DETECTED_KINDS.has(normalized) ? normalized : null;
}

function normalizeStaminaDone(item) {
  if (typeof item?.staminaDone === "boolean") return item.staminaDone;
  if (item?.stamina === undefined || item?.stamina === null || item?.stamina === "") return undefined;
  if (typeof item.stamina === "number") {
    if (!Number.isSafeInteger(item.stamina) || item.stamina < 0 || item.stamina > 9999) return undefined;
    return item.stamina === 0;
  }
  if (typeof item.stamina === "string") {
    const raw = item.stamina.normalize("NFKC").trim();
    const slashMatch = raw.match(/^(\d{1,4})\s*\/\s*\d{1,4}$/);
    if (slashMatch) return Number(slashMatch[1]) === 0;
    if (/^\d{1,4}$/.test(raw)) return Number(raw) === 0;
  }
  return undefined;
}

function dedupeNames(list, limit) {
  const result = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const cleaned = cleanName(item);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= limit) break;
  }
  return result;
}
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

function normalizeTotalTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TOTAL_TIMEOUT_MS;
  return Math.min(MAX_TOTAL_TIMEOUT_MS, Math.max(5_000, Math.floor(parsed)));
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

function normalizeVisionResult(parsed, { includeQuotas = false, kind = null } = {}) {
  const detectedKind = normalizeKind(parsed?.detectedKind);
  if (kind === "auto" && !detectedKind) {
    throw new VisionOcrError(502, "AI 无法判断截图类型，请手动选择截图类型后重试");
  }
  const effectiveKind = kind === "auto"
    ? detectedKind
    : (VALID_KINDS.has(kind) ? kind : null);

  if (effectiveKind === "other") {
    return {
      detectedKind: "other",
      accounts: [],
      roles: [],
      namedRaids: [],
      counts: [],
      quotas: [],
    };
  }

  const accounts = [];
  if (!effectiveKind || effectiveKind === "account") {
    const seenAccounts = new Set();
    for (const item of Array.isArray(parsed.accounts) ? parsed.accounts : []) {
      const name = cleanName(typeof item === "string" ? item : item?.name);
      const key = name.toLocaleLowerCase();
      if (!name || seenAccounts.has(key)) continue;
      seenAccounts.add(key);
      accounts.push({ name });
    }
  }

  const roles = [];
  if (!effectiveKind || effectiveKind === "roles" || effectiveKind === "servers" || effectiveKind === "raids") {
    const seenRoles = new Set();
    for (const item of Array.isArray(parsed.roles) ? parsed.roles : []) {
      const character = cleanName(item?.character ?? item?.name);
      if (!character) continue;
      const zone = cleanName(item?.zone ?? item?.server);
      const key = (zone + "\0" + character).toLocaleLowerCase();
      if (seenRoles.has(key)) continue;
      seenRoles.add(key);
      const profile = Tracker.normalizeCharacterProfile(item || {});
      const staminaDone = effectiveKind === "roles" || effectiveKind === "servers"
        ? undefined
        : normalizeStaminaDone(item);
      roles.push({
        character,
        ...profile,
        ...(zone ? { zone } : {}),
        ...(staminaDone !== undefined ? { staminaDone } : {}),
      });
    }
  }

  const namedRaids = [];
  if (!effectiveKind || effectiveKind === "raids") {
    const seenRaids = new Set();
    for (const item of Array.isArray(parsed.raids) ? parsed.raids : []) {
      const raid = cleanName(typeof item === "string" ? item : item?.raid ?? item?.name);
      const key = raid.toLocaleLowerCase();
      if (!raid || seenRaids.has(key)) continue;
      seenRaids.add(key);
      namedRaids.push({ raid });
    }
  }

  const counts = [];
  if (!effectiveKind || effectiveKind === "raids") {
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
  }

  const quotas = [];
  if (includeQuotas && (!effectiveKind || effectiveKind === "raids")) {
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
    detectedKind,
    accounts,
    roles,
    namedRaids,
    counts,
    quotas,
  };
}

function buildPrompt({ kind, server, raidCatalog, knownCharacters }) {
  const serverLabel = server === "season" ? "赛季服" : "常规服";
  const catalogList = dedupeNames(raidCatalog, 40);
  const characterList = dedupeNames(knownCharacters, 120);
  const kindHints = {
    roles: "这是一张《晶核》游戏「角色选择」或角色信息截图。重点提取所有角色名（character）、等级（level）、战力（power，保留数字或万/亿后缀）、区服（zone，若图中有展示）。accounts 请保持为空数组 []，不要把角色名填入 accounts。",
    raids: "这是一张《晶核》游戏「团本挑战统计」截图。重点提取每个角色在各个团本的次数读数（counts，格式 X/Y，原样保留截图中的数字）；如果底部或顶部有账号团本总奖励次数或单团本账号额度（如 180/180、4/15），也填入 quotas（总计的 raid 填 null）。同时从每个角色头像左下角提取等级（level）、从名字下方绿色体力图标旁提取当前绿色体力整数（stamina，0 表示今日已清；只取左侧当前绿色体力，不要把右侧储备体力当作当前体力）填入 roles。accounts 请保持为空数组 []。",
    servers: "这是一张《晶核》游戏「服务器列表」截图。重点提取每个区服（zone）以及该区服下的角色名（character）到 roles。accounts 请保持为空数组 []。",
    account: "这是一张《晶核》游戏「账号登录/用户中心」截图。重点提取账号名或脱敏手机号（accounts），不要把「最近」「最近登录」等角标字样拼进账号名。",
    auto: "这是一张《晶核》游戏截图。请先判断页面类型并填入 detectedKind：roles（角色选择/角色信息）、raids（团本挑战统计）、servers（服务器列表）、account（账号登录/用户中心）、other（主城大厅/商城/邮件/装备/其他游戏/非录入界面）之一；若为 other 请将所有数组返回空数组 []；否则仅按对应类型规则提取结构化数据（非 account 页面禁止把角色名填入 accounts；raids 页面可一并提取 roles 的 level 和当前绿色体力 stamina）。",
  };
  const catalogNote = catalogList.length
    ? `\n已知当前服团本目录参考：${catalogList.join("、")}。团本名请尽量对齐上述名称。`
    : "";
  const characterNote = characterList.length
    ? `\n已知当前账本角色名参考：${characterList.join("、")}。若截图中是这些角色，请优先对齐上述准确写法（生僻字或特殊符号请以此为准）。`
    : "";
  const schemaExample = kind === "auto"
    ? '{"detectedKind":"roles","accounts":[{"name":"账号名"}],"roles":[{"character":"角色名","level":85,"power":"23.5万","stamina":120,"zone":"区服名"}],"raids":["团本名"],"counts":[{"character":"角色名","raid":"团本名","reading":"3/5"}],"quotas":[{"raid":null,"reading":"180/180"}]}'
    : '{"accounts":[{"name":"账号名"}],"roles":[{"character":"角色名","level":85,"power":"23.5万","stamina":120,"zone":"区服名"}],"raids":["团本名"],"counts":[{"character":"角色名","raid":"团本名","reading":"3/5"}],"quotas":[{"raid":null,"reading":"180/180"}]}';

  return [
    `你是《晶核》（Crystal of Atlan）游戏截图数据提取助手。当前目标是「${serverLabel}」。`,
    kindHints[kind] || kindHints.roles,
    catalogNote,
    characterNote,
    "严格只输出一个 JSON 对象，不要附加任何解释或多余文字，字段结构如下：",
    schemaExample,
    "规则：",
    "1. 只输出截图中清晰可见的字段；未知的可选字段省略，不要猜测或编造数字。",
    "2. 没有对应数据的数组请返回空数组 []。",
    "3. reading 必须严格为 X/Y 格式，原样保留截图显示的分子和分母；stamina 仅填当前绿色体力数字（整数）。",
    kind === "auto" ? "4. detectedKind 必须严格为 roles、raids、servers、account、other 之一。" : "",
  ].filter(Boolean).join("\n");
}

function cleanTrim(value) {
  return typeof value === "string" ? value.trim() : "";
}

function defaultProviderId(slotIndex) {
  if (slotIndex === 0) return "primary";
  if (slotIndex === 1) return "backup";
  return "provider-" + (slotIndex + 1);
}

function allocateProviderId(rawId, slotIndex, seenIds) {
  const cleaned = cleanTrim(rawId).toLowerCase();
  if (/^[a-z0-9_-]{1,24}$/.test(cleaned) && cleaned !== "auto") {
    if (seenIds.has(cleaned)) {
      console.warn("AI 视觉配置存在重复模型 ID，已忽略重复项:", cleaned);
      return null;
    }
    return cleaned;
  }
  const preferred = defaultProviderId(slotIndex);
  if (!seenIds.has(preferred)) return preferred;
  for (let k = Math.max(2, slotIndex + 1); k <= MAX_PROVIDERS + 16; k += 1) {
    const candidate = "provider-" + k;
    if (!seenIds.has(candidate)) return candidate;
  }
  return null;
}

function formatProviderLabel(slotIndex, id, customLabel, modelName) {
  const explicit = cleanName(customLabel, 40);
  if (explicit) return explicit;
  let prefix = "模型 " + (slotIndex + 1) + " · ";
  if (slotIndex === 0 || id === "primary") prefix = "主 · ";
  else if (slotIndex === 1 || id === "backup") prefix = "备 · ";
  return prefix + cleanName(modelName, 34);
}

function pickPairedDefault(primaryUrl, primaryKey, fallbackEntries = []) {
  const cleanUrl = cleanTrim(primaryUrl);
  const cleanKey = cleanTrim(primaryKey);
  const primaryEndpoint = buildEndpoint(cleanUrl);
  if (primaryEndpoint && cleanKey) {
    return { baseUrl: cleanUrl, endpoint: primaryEndpoint, apiKey: cleanKey };
  }
  for (const item of fallbackEntries) {
    if (!item || typeof item !== "object") continue;
    const itemUrl = cleanTrim(item.baseUrl);
    const itemKey = cleanTrim(item.apiKey);
    const itemEndpoint = buildEndpoint(itemUrl);
    if (itemEndpoint && itemKey) {
      return { baseUrl: itemUrl, endpoint: itemEndpoint, apiKey: itemKey };
    }
  }
  return null;
}

function normalizeCandidateList(entries, { pairedDefault = null } = {}) {
  const list = [];
  const seenIds = new Set();
  const seenFingerprints = new Set();

  for (const [arrayIndex, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const slotIndex = Number.isInteger(entry.slotIndex) ? entry.slotIndex : arrayIndex;
    const rawUrl = cleanTrim(entry.baseUrl);
    const rawKey = cleanTrim(entry.apiKey);
    const rawModel = cleanTrim(entry.model);
    if (!rawModel) continue;

    const endpoint = buildEndpoint(rawUrl || pairedDefault?.baseUrl || "");
    if (!endpoint) continue;

    let resolvedKey = rawKey;
    if (!resolvedKey && pairedDefault && endpoint === pairedDefault.endpoint) {
      resolvedKey = pairedDefault.apiKey;
    }
    if (!resolvedKey) continue;

    const id = allocateProviderId(entry.id, slotIndex, seenIds);
    if (!id) continue;
    seenIds.add(id);

    const fingerprint = endpoint + "\0" + rawModel + "\0" + resolvedKey;
    if (seenFingerprints.has(fingerprint)) {
      console.warn("AI 视觉配置存在相同模型与接口的重复槽位:", id);
    }
    seenFingerprints.add(fingerprint);

    if (list.length >= MAX_PROVIDERS) {
      console.warn("AI 视觉模型数量超过上限（最多 " + MAX_PROVIDERS + " 个），多余配置已忽略");
      break;
    }

    list.push({
      id,
      label: formatProviderLabel(slotIndex, id, entry.label, rawModel),
      endpoint,
      apiKey: resolvedKey,
      model: rawModel,
    });
  }

  return list;
}

function resolveProviders({
  providers,
  providersJson,
  env = process.env,
  baseUrl,
  apiKey,
  model,
  label,
  backupBaseUrl,
  backupApiKey,
  backupModel,
  backupLabel,
}) {
  if (Array.isArray(providers)) {
    const pairedDefault = pickPairedDefault(baseUrl, apiKey, providers);
    return {
      list: normalizeCandidateList(providers, { pairedDefault }),
      configError: "",
    };
  }

  const rawJson = typeof providersJson === "string" ? providersJson.trim() : "";
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      const configError = "JINGHE_VISION_PROVIDERS 配置格式无效，请检查 JSON 数组";
      console.warn(configError);
      return { list: [], configError };
    }
    if (!Array.isArray(parsed)) {
      const configError = "JINGHE_VISION_PROVIDERS 配置格式无效，必须为 JSON 数组";
      console.warn(configError);
      return { list: [], configError };
    }
    const pairedDefault = pickPairedDefault(baseUrl, apiKey, parsed);
    return {
      list: normalizeCandidateList(parsed, { pairedDefault }),
      configError: "",
    };
  }

  const slots = [];
  const primaryBaseUrl = cleanTrim(baseUrl);
  const primaryApiKey = cleanTrim(apiKey);
  const primaryModel = cleanTrim(model);
  if (primaryBaseUrl && primaryApiKey && primaryModel) {
    slots.push({
      slotIndex: 0,
      id: "primary",
      label,
      baseUrl: primaryBaseUrl,
      apiKey: primaryApiKey,
      model: primaryModel,
    });
  }

  const legacyBackup = {
    baseUrl: cleanTrim(backupBaseUrl),
    apiKey: cleanTrim(backupApiKey),
    model: cleanTrim(backupModel),
    label: cleanTrim(backupLabel),
  };
  const hasLegacyBackup = Boolean(legacyBackup.baseUrl || legacyBackup.apiKey || legacyBackup.model || legacyBackup.label);
  const envSlot2 = {
    baseUrl: cleanTrim(env?.JINGHE_VISION_2_BASE_URL),
    apiKey: cleanTrim(env?.JINGHE_VISION_2_API_KEY),
    model: cleanTrim(env?.JINGHE_VISION_2_MODEL),
    label: cleanTrim(env?.JINGHE_VISION_2_LABEL),
    id: cleanTrim(env?.JINGHE_VISION_2_ID),
  };
  const hasEnvSlot2 = Boolean(envSlot2.baseUrl || envSlot2.apiKey || envSlot2.model || envSlot2.label || envSlot2.id);

  if (hasLegacyBackup) {
    if (hasEnvSlot2) {
      console.warn("同时配置了 JINGHE_VISION_BACKUP_* 与 JINGHE_VISION_2_*，第 2 槽位优先使用 BACKUP_* 配置");
    }
    slots.push({
      slotIndex: 1,
      id: "backup",
      label: legacyBackup.label,
      baseUrl: legacyBackup.baseUrl,
      apiKey: legacyBackup.apiKey,
      model: legacyBackup.model || primaryModel,
    });
  } else if (hasEnvSlot2 && envSlot2.model) {
    slots.push({
      slotIndex: 1,
      id: envSlot2.id,
      label: envSlot2.label,
      baseUrl: envSlot2.baseUrl,
      apiKey: envSlot2.apiKey,
      model: envSlot2.model,
    });
  }

  for (let n = 3; n <= MAX_PROVIDERS; n += 1) {
    const slotModel = cleanTrim(env?.["JINGHE_VISION_" + n + "_MODEL"]);
    if (!slotModel) continue;
    slots.push({
      slotIndex: n - 1,
      id: cleanTrim(env?.["JINGHE_VISION_" + n + "_ID"]),
      label: cleanTrim(env?.["JINGHE_VISION_" + n + "_LABEL"]),
      baseUrl: cleanTrim(env?.["JINGHE_VISION_" + n + "_BASE_URL"]),
      apiKey: cleanTrim(env?.["JINGHE_VISION_" + n + "_API_KEY"]),
      model: slotModel,
    });
  }

  const pairedDefault = pickPairedDefault(primaryBaseUrl, primaryApiKey);
  return { list: normalizeCandidateList(slots, { pairedDefault }), configError: "" };
}

function buildAbortError(callerSignal) {
  if (callerSignal?.aborted) {
    return new VisionOcrError(499, "AI 识别已取消");
  }
  return new VisionOcrError(504, "AI 识别超时，请重试或改用本地识别");
}

function raceWithSignal(promise, combinedSignal, callerSignal) {
  if (callerSignal?.aborted) {
    return Promise.reject(buildAbortError(callerSignal));
  }
  if (combinedSignal?.aborted) {
    return Promise.reject(buildAbortError(callerSignal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(buildAbortError(callerSignal));
    combinedSignal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        combinedSignal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        combinedSignal?.removeEventListener("abort", onAbort);
        if (callerSignal?.aborted || combinedSignal?.aborted) {
          reject(buildAbortError(callerSignal));
        } else {
          reject(error);
        }
      }
    );
  });
}

function sleepWithSignal(delayMs, callerSignal) {
  if (callerSignal?.aborted) {
    return Promise.reject(buildAbortError(callerSignal));
  }
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(buildAbortError(callerSignal));
    };
    const timer = setTimeout(() => {
      callerSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    callerSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createVisionOcr({
  env = process.env,
  baseUrl = env.JINGHE_VISION_BASE_URL,
  apiKey = env.JINGHE_VISION_API_KEY,
  model = env.JINGHE_VISION_MODEL,
  label = env.JINGHE_VISION_LABEL,
  backupBaseUrl = env.JINGHE_VISION_BACKUP_BASE_URL,
  backupApiKey = env.JINGHE_VISION_BACKUP_API_KEY,
  backupModel = env.JINGHE_VISION_BACKUP_MODEL,
  backupLabel = env.JINGHE_VISION_BACKUP_LABEL,
  providersJson = env.JINGHE_VISION_PROVIDERS,
  providers: configuredProviders,
  timeoutMs = env.JINGHE_VISION_TIMEOUT_MS,
  totalTimeoutMs = env.JINGHE_VISION_TOTAL_TIMEOUT_MS,
  retryDelayMs = 1200,
  fetch = globalThis.fetch,
} = {}) {
  const { list: providerList, configError } = resolveProviders({
    providers: configuredProviders,
    providersJson,
    env,
    baseUrl,
    apiKey,
    model,
    label,
    backupBaseUrl,
    backupApiKey,
    backupModel,
    backupLabel,
  });
  const publicProviders = providerList.map(({ id, label: displayLabel }) => ({ id, label: displayLabel }));
  const timeout = normalizeTimeout(timeoutMs);
  const totalTimeout = normalizeTotalTimeout(totalTimeoutMs);
  const parsedRetryDelay = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) >= 0
    ? Math.min(Number(retryDelayMs), 5000)
    : 1200;
  const enabled = providerList.length > 0;

  async function postCompletion(target, body, { callerSignal, attemptDeadline }) {
    if (callerSignal?.aborted) {
      throw buildAbortError(callerSignal);
    }
    const remaining = Math.floor(attemptDeadline - performance.now());
    const attemptTimeout = Math.min(timeout, remaining);
    if (attemptTimeout < 50) {
      throw new VisionOcrError(504, "AI 识别超时，请重试或改用本地识别");
    }

    const timeoutSignal = AbortSignal.timeout(attemptTimeout);
    const combinedSignal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    let response;
    try {
      response = await fetch(target.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + target.apiKey,
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (error) {
      if (callerSignal?.aborted) {
        throw buildAbortError(callerSignal);
      }
      if (timeoutSignal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new VisionOcrError(504, "AI 识别超时，请重试或改用本地识别");
      }
      throw new VisionOcrError(502, "无法连接 AI 视觉接口，请检查网络或接口地址");
    }
    return { response, combinedSignal };
  }

  async function callSingleProvider(target, prompt, image, server, { kind, allowTransientRetry, callerSignal, attemptDeadline }) {
    const basePayload = {
      model: target.model,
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

    let requestPayload = { ...basePayload, response_format: { type: "json_object" } };
    let { response, combinedSignal } = await postCompletion(target, requestPayload, { callerSignal, attemptDeadline });
    if (response.status === 400) {
      const errorText = await raceWithSignal(response.text(), combinedSignal, callerSignal).catch((error) => {
        if (error instanceof VisionOcrError) throw error;
        return "";
      });
      if (!errorText || /response_format|json_object/i.test(errorText)) {
        requestPayload = basePayload;
        ({ response, combinedSignal } = await postCompletion(target, requestPayload, { callerSignal, attemptDeadline }));
      } else {
        throw new VisionOcrError(502, "AI 视觉接口拒绝了请求（HTTP 400）");
      }
    }

    if ((response.status === 429 || response.status === 503) && allowTransientRetry) {
      await response.body?.cancel?.().catch(() => {});
      const retryAfterSec = Number(response.headers?.get?.("retry-after"));
      const rawDelay = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 3000)
        : parsedRetryDelay;
      const maxSleep = Math.max(0, Math.floor(attemptDeadline - performance.now() - MIN_STAGE_TIMEOUT_MS));
      const delayMs = Math.min(rawDelay, maxSleep);
      if (attemptDeadline - performance.now() >= MIN_STAGE_TIMEOUT_MS) {
        if (delayMs > 0) {
          await sleepWithSignal(delayMs, callerSignal);
        }
        if (attemptDeadline - performance.now() >= MIN_STAGE_TIMEOUT_MS) {
          ({ response, combinedSignal } = await postCompletion(target, requestPayload, { callerSignal, attemptDeadline }));
        }
      }
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {});
      throw new VisionOcrError(502, "AI 视觉接口鉴权失败，请检查服务端 API Key 配置");
    }
    if (response.status === 429) {
      await response.body?.cancel?.().catch(() => {});
      throw new VisionOcrError(429, "AI 视觉接口请求过于频繁，请稍后重试");
    }
    if (response.status === 503) {
      await response.body?.cancel?.().catch(() => {});
      throw new VisionOcrError(503, "AI 视觉服务暂时繁忙，请稍后重试");
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new VisionOcrError(502, "AI 视觉接口返回异常（HTTP " + response.status + "）");
    }

    let payload;
    try {
      payload = await raceWithSignal(response.json(), combinedSignal, callerSignal);
    } catch (error) {
      if (error instanceof VisionOcrError) throw error;
      throw new VisionOcrError(502, "AI 视觉接口返回了无效的 JSON");
    }

    const parsed = parseModelJson(extractMessageText(payload));
    return normalizeVisionResult(parsed, { includeQuotas: server === "regular", kind });
  }

  async function recognize({
    image,
    kind = "roles",
    server = "regular",
    raidCatalog = [],
    knownCharacters = [],
    provider = "auto",
    signal: callerSignal,
    deadline,
  }) {
    if (callerSignal?.aborted) {
      throw buildAbortError(callerSignal);
    }
    if (!enabled) {
      throw new VisionOcrError(503, configError || "服务端尚未配置 AI 视觉识别接口");
    }
    if (!REQUEST_KINDS.has(kind)) throw new VisionOcrError(400, "不支持的截图类型");
    if (!VALID_SERVERS.has(server)) throw new VisionOcrError(400, "不支持的游戏服类型");

    const requested = typeof provider === "string" && provider.trim()
      ? provider.trim().toLowerCase()
      : "auto";
    let chain;
    if (requested === "auto") {
      chain = providerList;
    } else {
      const matched = providerList.find((item) => item.id === requested);
      if (!matched) {
        throw new VisionOcrError(400, "所选 AI 识别模型未配置");
      }
      chain = [matched];
    }

    const ownDeadline = performance.now() + totalTimeout;
    const effectiveDeadline = Number.isFinite(deadline)
      ? Math.min(deadline, ownDeadline)
      : ownDeadline;

    const prompt = buildPrompt({ kind, server, raidCatalog, knownCharacters });
    let lastError;
    for (let i = 0; i < chain.length; i += 1) {
      if (callerSignal?.aborted) {
        throw buildAbortError(callerSignal);
      }
      const remainingTotal = effectiveDeadline - performance.now();
      if (remainingTotal < MIN_STAGE_TIMEOUT_MS) {
        throw lastError || new VisionOcrError(504, "AI 识别总超时，请重试或改用本地识别");
      }
      const remainingCandidates = chain.length - i;
      const stageBudget = Math.floor(remainingTotal / remainingCandidates);
      const attemptDeadline = Math.min(effectiveDeadline, performance.now() + Math.max(MIN_STAGE_TIMEOUT_MS, stageBudget));

      const target = chain[i];
      try {
        const result = await callSingleProvider(target, prompt, image, server, {
          kind,
          allowTransientRetry: i === chain.length - 1,
          callerSignal,
          attemptDeadline,
        });
        return {
          ...result,
          provider: {
            id: target.id,
            label: target.label,
            fallback: i > 0,
          },
        };
      } catch (error) {
        if (callerSignal?.aborted || error?.status === 499) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError;
  }

  return {
    enabled,
    configError,
    totalTimeoutMs: totalTimeout,
    providers: publicProviders,
    recognize,
  };
}

module.exports = {
  createVisionOcr,
  VisionOcrError,
  normalizeVisionResult,
};
