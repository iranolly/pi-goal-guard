// Goal Guard core: config-driven task goal maintenance + one-shot [Goal fact] reminder.
// Pure event/state logic. Transport (screen/maintain) is injected from ../shared/review.ts.
// Filesystem: reads <root>/.pi/goal-guard/config.json; persists goal records (no raw conversations)
// atomically under <root>/.pi/goal-guard/state/sessions/<sessionId>.json with a checksum.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { runSharedMaintain, cancelSharedTurn, readSharedRecord, writeSharedRecord } from "../shared/turn-maintain.mjs";
import { recordError, readSessionDiagnostics, readLastError, logPath, sanitizeDiagnosticFields, recordDiagnostic } from "../shared/diagnostics.mjs";

export const MARKER = "[Goal fact]";
export const PRODUCT = "goal-guard";
export const VERSION = "1.2.0";

const LIMITS = Object.freeze({
  goal: 300,
  decisions: 16,
  decision: 300,
  branch: 300,
  branches: 32,
  sourceUser: 200,
  user: 2000,
  answer: 4000,
  bytes: 32768,
  buffer: 32,
  configBytes: 1_000_000,
  stateBytes: 1_000_000,
});

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SENSITIVE_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|authorization)\b\s*[:=：]\s*\S{3,}/i,
];
const INTERNAL_LINE_RES = [
  /\[Goal fact\]/,
];
const DEFAULT_COUNTS = Object.freeze({
  turns: 0, evals: 0, screened: 0, reviews: 0, incoming: 0, maintains: 0, deviated: 0,
  sampleTurns: 0, remindersArmed: 0, remindersInjected: 0, staleDropped: 0, errors: 0,
});
const ACTIONS = new Set(["keep", "modify", "pause", "withdraw", "branch"]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasSensitive(text) {
  return SENSITIVE_RES.some((re) => re.test(text));
}

function safeSid(sid) {
  return typeof sid === "string"
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(sid)
    && !sid.includes("..");
}

function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (process.platform === "win32") return ra.toLowerCase() === rb.toLowerCase();
  return ra === rb;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function checksumOf(payload) {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

function isInt(v, min, max) {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

// ---------- config ----------

function parseModelRef(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.provider !== "string" || typeof raw.model !== "string") return null;
  const provider = raw.provider.trim();
  const model = raw.model.trim();
  if (!provider || !model || provider.length > 200 || model.length > 200) return null;
  if (CONTROL_RE.test(provider) || CONTROL_RE.test(model)) return null;
  return { provider, model };
}

export function validateConfig(raw, root) {
  const invalid = (error) => ({ valid: false, enabled: false, error });
  if (!isPlainObject(raw)) return invalid("config_schema_invalid");
  if (raw.schema !== 1) return invalid("config_schema_invalid");
  if (typeof raw.root !== "string" || raw.root.length === 0 || raw.root.length > 4096) return invalid("config_root_invalid");
  if (!samePath(raw.root, root)) return invalid("config_root_mismatch");
  if (typeof raw.epoch !== "string" || raw.epoch.length === 0 || raw.epoch.length > 128 || CONTROL_RE.test(raw.epoch)) return invalid("config_epoch_invalid");
  const guard = raw.guard;
  if (!isPlainObject(guard)) return invalid("config_guard_invalid");
  if (typeof guard.enabled !== "boolean") return invalid("config_guard_invalid");
  let models = null;
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) return invalid("config_models_invalid");
    models = {};
    if (raw.models.review !== undefined) {
      const review = parseModelRef(raw.models.review);
      if (!review) return invalid("config_review_model_invalid");
      models.review = review;
    }
    if (raw.models.decision !== undefined) {
      const decision = parseModelRef(raw.models.decision);
      if (!decision) return invalid("config_decision_model_invalid");
      models.decision = decision;
    }
  }
  if (guard.enabled !== true) {
    return { valid: true, enabled: false, epoch: raw.epoch, root: path.resolve(root), models };
  }
  if (!models || !models.review) return invalid("config_review_model_missing");
  if (!isInt(guard.every, 1, 100)) return invalid("config_every_invalid");
  if (!isInt(guard.threshold, 0, 100)) return invalid("config_threshold_invalid");
  if (!isPlainObject(guard.allow) || !Array.isArray(guard.allow.sessions)) return invalid("config_allow_invalid");
  const sessions = [];
  for (const item of guard.allow.sessions) {
    if (item === "*") {
      sessions.push("*");
      continue;
    }
    if (!safeSid(item)) return invalid("config_allow_invalid");
    sessions.push(item);
  }
  return {
    valid: true,
    enabled: true,
    epoch: raw.epoch,
    root: path.resolve(root),
    every: guard.every,
    threshold: guard.threshold,
    sessions,
    models,
  };
}

export function loadConfig(root) {
  const file = path.join(root, ".pi", "goal-guard", "config.json");
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (err && err.code === "ENOENT") return { valid: false, enabled: false, error: "config_missing" };
    return { valid: false, enabled: false, error: "config_unreadable" };
  }
  if (!stat.isFile() || stat.size > LIMITS.configBytes) return { valid: false, enabled: false, error: "config_unreadable" };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { valid: false, enabled: false, error: "config_json_invalid" };
  }
  return validateConfig(raw, root);
}

function isAllowed(cfg, sid) {
  if (!cfg || cfg.valid !== true || cfg.enabled !== true || !safeSid(sid)) return false;
  return cfg.sessions.includes("*") || cfg.sessions.includes(sid);
}

// ---------- state persistence ----------

function stateDir(root) {
  return path.join(root, ".pi", "goal-guard", "state", "sessions");
}

function stateFile(root, sid) {
  if (!safeSid(sid)) return null;
  return path.join(stateDir(root), `${sid}.json`);
}

function validGoal(goal) {
  if (goal === null) return true;
  if (!isPlainObject(goal)) return false;
  if (typeof goal.text !== "string" || goal.text.trim().length === 0 || goal.text.length > LIMITS.goal) return false;
  if (CONTROL_RE.test(goal.text) || goal.text.includes(MARKER)) return false;
  if (goal.provenance !== "user") return false;
  if (typeof goal.sourceUser !== "string" || goal.sourceUser.length > LIMITS.sourceUser) return false;
  if (typeof goal.establishedAt !== "string") return false;
  return isInt(goal.seq, 0, Number.MAX_SAFE_INTEGER);
}

function validStateRecord(record, root, sid) {
  if (!isPlainObject(record)) return false;
  if (record.schema !== 1) return false;
  if (typeof record.root !== "string" || !samePath(record.root, root)) return false;
  if (record.sessionId !== sid) return false;
  if (typeof record.epoch !== "string") return false;
  if (!isInt(record.revision, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (!validGoal(record.goal)) return false;
  if (!Array.isArray(record.decisions) || record.decisions.length > LIMITS.decisions) return false;
  for (const d of record.decisions) {
    if (typeof d !== "string" || d.length === 0 || d.length > LIMITS.decision) return false;
    if (CONTROL_RE.test(d) || d.includes(MARKER)) return false;
  }
  if (!["active", "paused", "withdrawn", "completed"].includes(record.state)) return false;
  if (!Array.isArray(record.branches) || record.branches.length > LIMITS.branches) return false;
  for (const b of record.branches) {
    if (!isPlainObject(b)) return false;
    if (typeof b.text !== "string" || b.text.length === 0 || b.text.length > LIMITS.branch) return false;
    if (CONTROL_RE.test(b.text) || b.text.includes(MARKER) || b.provenance !== "user" || typeof b.at !== "string") return false;
  }
  if (!isInt(record.lastEvalSeq, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (!isInt(record.processedSeq, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (!isPlainObject(record.counts)) return false;
  if (typeof record.disarmed !== "boolean") return false;
  return true;
}

function readState(root, sid) {
  return readSharedRecord(root, sid);
}
function writeState(root, sid, record) {
  return writeSharedRecord(root, sid, record);
}

// ---------- text helpers ----------

function exactUserMessageText(message) {
  if (!message || message.role !== "user") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  let out = "";
  let hasText = false;
  for (const block of content) {
    if (!block || typeof block !== "object") return null;
    if (block.type === "text" && typeof block.text === "string") {
      out += block.text;
      hasText = true;
    } else return null;
  }
  return hasText ? out : null;
}

function contentHasMarker(content) {
  if (typeof content === "string") return content.includes(MARKER);
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (typeof b.text === "string" && b.text.includes(MARKER)) return true;
    }
  }
  return false;
}

function cleanVisibleFragment(raw) {
  const text = raw.replace(/\r\n/g, "\n");
  const kept = [];
  for (const line of text.split("\n")) {
    if (INTERNAL_LINE_RES.some((re) => re.test(line))) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function joinVisibleFragments(fragments) {
  let out = "";
  let last = "";
  for (const raw of fragments) {
    if (typeof raw !== "string") continue;
    const f = cleanVisibleFragment(raw);
    if (!f) continue;
    if (f === last || out.endsWith(f)) continue;
    if (last && f.startsWith(last)) {
      // Adjacent repeated fragment (e.g. pre-tool text repeated after tool result).
      out = out.slice(0, Math.max(0, out.length - last.length));
      out = out ? `${out}\n${f}` : f;
      last = f;
      continue;
    }
    if (last && last.startsWith(f)) continue;
    out = out ? `${out}\n${f}` : f;
    last = f;
  }
  return out;
}

// Extract all visible assistant text blocks after the last user message matching expectedUser.
// Tool calls / thinking / tool results / system messages are ignored; a tool turn still counts
// if it carries visible text. The user boundary must match the raw input text verbatim.
export function extractBoundary(event, expectedUser) {
  if (typeof expectedUser !== "string" || expectedUser.length === 0) return null;
  const ec = event && event.context;
  const messages = ec && (Array.isArray(ec.contextMessages)
    ? ec.contextMessages
    : Array.isArray(ec.llmMessages)
      ? ec.llmMessages
      : Array.isArray(ec.messages)
        ? ec.messages
        : null);
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let uIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const t = exactUserMessageText(m);
    if (t === expectedUser) {
      uIdx = i;
      break;
    }
    // Any other real user message after the boundary invalidates this run.
    if (t !== null) return null;
  }
  if (uIdx < 0) return null;
  const fragments = [];
  let assistantCount = 0;
  for (let i = uIdx + 1; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "assistant") {
      assistantCount += 1;
      const content = m.content;
      if (typeof content === "string") {
        if (content.trim()) fragments.push(content);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string") {
          if (b.text.trim()) fragments.push(b.text);
        }
        // thinking / toolCall / toolResult / other blocks are ignored (visible text kept).
      }
    } else if (m.role === "user") {
      if (exactUserMessageText(m) !== null) return null;
    }
    // tool / toolResult / system messages ignored.
  }
  if (assistantCount === 0) return null;
  const answer = joinVisibleFragments(fragments);
  if (!answer) return null;
  return { user: expectedUser, answer };
}

// Any per-request system fact containing [Goal fact] marks a reminder turn:
// Guard must not maintain, evaluate, count turns or arm reminders for it
// (only the original natural user turn is maintained).
function hasInjectedContinuation(event) {
  try {
    const ec = event && event.context;
    const msgs = ec && (Array.isArray(ec.contextMessages) ? ec.contextMessages
      : Array.isArray(ec.llmMessages) ? ec.llmMessages
        : Array.isArray(ec.messages) ? ec.messages : null);
    if (Array.isArray(msgs)) {
      for (const m of msgs) {
        if (!m || typeof m !== "object") continue;
        if (m.role === "system") {
          const c = m.content;
          const text = typeof c === "string" ? c
            : Array.isArray(c) ? c.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("") : "";
          // Injected continuation/reminder facts are per-request system messages
          // (inserted after the leading system prompt, before the user message).
          if (text.includes(MARKER)) return true;
        }
      }
    }
    const entries = Array.isArray(event && event.entries) ? event.entries : [];
    const ce = ec && Array.isArray(ec.contextEntries) ? ec.contextEntries : [];
  } catch { /* fail closed: treat as not injected */ }
  return false;
}

function validateTurnText(user, answer) {
  if (typeof user !== "string" || user.trim().length === 0 || user.length > LIMITS.user) {
    return { ok: false, reason: "material_user" };
  }
  if (CONTROL_RE.test(user) || user.includes(MARKER) || hasSensitive(user) || user.trim().startsWith("/")) {
    return { ok: false, reason: "material_user" };
  }
  if (typeof answer !== "string" || answer.trim().length === 0 || answer.length > LIMITS.answer) {
    return { ok: false, reason: "material_answer" };
  }
  if (CONTROL_RE.test(answer) || answer.includes(MARKER) || hasSensitive(answer)) {
    return { ok: false, reason: "material_answer" };
  }
  if (Buffer.byteLength(JSON.stringify({ user, answer }), "utf8") > LIMITS.bytes) {
    return { ok: false, reason: "material_too_long" };
  }
  return { ok: true };
}

function buildFactText(goal, decisions) {
  const dec = Array.isArray(decisions) && decisions.length > 0 ? decisions.join("；") : "（无）";
  return `${MARKER} 当前任务事实（临时提醒，仅本轮一次；仅为事实提醒，不覆盖用户本轮要求）：目标：${goal}；已确认决定：${dec}。`;
}

function validateInjectionMessages(messages, expectedUser) {
  if (!Array.isArray(messages) || messages.length < 2) return false;
  if (!messages[0] || messages[0].role !== "system") return false;
  for (const m of messages) {
    if (m && contentHasMarker(m.content)) return false;
  }
  // Pi 1.12 may append request-local custom messages after the user prompt
  // (e.g. inject-current-time). Only a fresh natural request whose last
  // non-custom message is the exact current user message is eligible.
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") return false;
    if (m.role === "custom") continue;
    if (m.role !== "user") return false;
    userIndex = i;
    break;
  }
  if (userIndex < 1) return false;
  const lastText = exactUserMessageText(messages[userIndex]);
  if (lastText === null || lastText !== expectedUser) return false;
  return true;
}

function normalizeCounts(raw) {
  const out = {};
  for (const key of Object.keys(DEFAULT_COUNTS)) {
    out[key] = isInt(raw && raw[key], 0, Number.MAX_SAFE_INTEGER) ? raw[key] : 0;
  }
  return out;
}

function validateMaintainResult(r) {
  if (!isPlainObject(r)) throw new Error("invalid_maintain_result");
  if (typeof r.action !== "string" || !ACTIONS.has(r.action)) throw new Error("invalid_maintain_result");
  if (typeof r.deviated !== "boolean") throw new Error("invalid_maintain_result");
  if (typeof r.goal !== "string" || r.goal.trim().length === 0 || r.goal.length > LIMITS.goal) {
    throw new Error("invalid_maintain_result");
  }
  if (CONTROL_RE.test(r.goal) || r.goal.includes(MARKER) || hasSensitive(r.goal)) {
    throw new Error("invalid_maintain_result");
  }
  if (!Array.isArray(r.decisions) || r.decisions.length > LIMITS.decisions) throw new Error("invalid_maintain_result");
  for (const d of r.decisions) {
    if (typeof d !== "string" || d.trim().length === 0 || d.length > LIMITS.decision) {
      throw new Error("invalid_maintain_result");
    }
    if (CONTROL_RE.test(d) || d.includes(MARKER)) throw new Error("invalid_maintain_result");
  }
  if (typeof r.branch !== "string" || r.branch.length > LIMITS.branch) throw new Error("invalid_maintain_result");
  if (CONTROL_RE.test(r.branch) || r.branch.includes(MARKER)) throw new Error("invalid_maintain_result");
  if (r.action === "branch" && r.branch.trim().length === 0) throw new Error("invalid_maintain_result");
  return {
    goal: r.goal.trim(),
    decisions: r.decisions.map((d) => d.trim()),
    action: r.action,
    branch: r.branch.trim(),
    deviated: r.deviated,
  };
}

function buildBatchMaterial(goal, decisions, batch) {
  let user = batch.map((t) => t.user).join("\n\n");
  let answer = batch.map((t) => t.answer).join("\n\n");
  // Bound by transport material limits while keeping the most recent tail.
  if (user.length > LIMITS.user) user = user.slice(user.length - LIMITS.user);
  if (answer.length > LIMITS.answer) answer = answer.slice(answer.length - LIMITS.answer);
  return { goal, decisions: decisions.slice(), user, answer };
}

function sidOf(ctx) {
  try {
    const sm = ctx && ctx.sessionManager;
    const sid = sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : null;
    return typeof sid === "string" && sid.length > 0 ? sid : null;
  } catch {
    return null;
  }
}

function modelAvailableIn(registry, ref, kind) {
  if (!ref) return null;
  if (!registry) return false;
  try {
    if (kind === "classifier") {
      let m = null;
      if (typeof registry.findOfType === "function") {
        try { m = registry.findOfType("classifier", ref.provider, ref.model) || null; } catch { m = null; }
      }
      if (!m && typeof registry.getModelOfType === "function") {
        try { m = registry.getModelOfType("classifier", ref.provider, ref.model) || null; } catch { m = null; }
      }
      if (!m && typeof registry.find === "function") m = registry.find(ref.provider, ref.model) || null;
      if (!m || m.type !== "classifier") return false;
      if (typeof registry.hasConfiguredAuth === "function") {
        try { if (registry.hasConfiguredAuth(m) === false) return false; } catch { /* ignore */ }
      }
      return true;
    }
    let m = typeof registry.find === "function" ? registry.find(ref.provider, ref.model) : null;
    if (!m && typeof registry.getProvider === "function") {
      try {
        const provider = registry.getProvider(ref.provider);
        const all = provider && typeof provider.getAllModels === "function" ? provider.getAllModels() : [];
        m = Array.isArray(all) ? all.find((x) => x && x.provider === ref.provider && x.id === ref.model) : null;
      } catch { /* ignore */ }
    }
    if (!m || (m.type !== undefined && m.type !== "chat")) return false;
    if (typeof registry.hasConfiguredAuth === "function") {
      try { if (registry.hasConfiguredAuth(m) === false) return false; } catch { /* ignore */ }
    }
    return true;
  } catch {
    return false;
  }
}

function setupHint(cfg, availability, sid) {
  if (!cfg.valid) {
    if (cfg.error === "config_missing") {
      return "未找到 .pi/goal-guard/config.json：请复制 examples/config.example.json 到该路径，填写 root、epoch、guard 与 models.review（可选 models.decision），详见 README。";
    }
    return `配置无效（${cfg.error || "config_invalid"}）：请检查 .pi/goal-guard/config.json 的 root/epoch/guard/models；models.review 必填并指向 Pi 中可用的聊天模型，models.decision 可选并指向 Pi 的 classifier/decision 模型。`;
  }
  if (cfg.enabled !== true) return "配置有效但 guard.enabled=false；改为 true 并重新加载会话后启用。";
  if (cfg.models && cfg.models.review && availability.review === false) {
    return `models.review 不可用（${cfg.models.review.provider}/${cfg.models.review.model}）：请先在 Pi 中配置该 provider、模型和凭据（/login 或 models.json），或修改 config.json。`;
  }
  if (cfg.models && cfg.models.decision && availability.decision === false) {
    return `models.decision 不可用（${cfg.models.decision.provider}/${cfg.models.decision.model}）：请在 Pi 中配置对应的 classifier 模型及凭据（/login、环境变量或 models.json 的 type:"classifier" 条目），或删除 models.decision 以改用 models.review 初筛。`;
  }
  if (!isAllowed(cfg, sid)) return '当前会话不在 guard.allow.sessions 中；确认隐私范围后把会话 id（或 "*"）加入 config.json。';
  return null;
}

export function createGoalGuard({ root, screen, maintain, incoming, judgeEnd, review } = {}) {
  if (typeof root !== "string" || root.length === 0 || !path.isAbsolute(root)) {
    throw new Error("guard_root_invalid");
  }
  if (typeof screen !== "function" || typeof maintain !== "function") {
    throw new Error("guard_requires_screen_and_maintain");
  }
  const incomingCheck = typeof incoming === "function" ? incoming : null;
  const reviewFn = typeof review === "function" ? review : null;
  const ROOT = path.resolve(root);
  const sessions = new Map();

  function blankCounts() {
    return { ...DEFAULT_COUNTS };
  }

  function getRt(sid) {
    if (!sessions.has(sid)) {
      sessions.set(sid, {
        sid,
        loaded: false,
        configEpoch: null,
        record: null,
        counts: blankCounts(),
        lastOutcome: "idle",
        buffer: [],
        turnCounter: 0,
        lastTurnSeq: 0,
        inputSeq: 0,
        pendingReminder: null,
        correctionPending: null,
        precheck: null,
        inflight: null,
        sharedEval: null,
        activeRun: false,
        runSeq: 0,
        currentRunInput: null,
        runInputAvailable: false,
        runIsNatural: false,
        lastMaintainedInputSeq: -1,
        runHadTool: false,
        runHadReminder: false,
        runInvalid: false,
        runRequested: false,
        settledTurn: null,
        localOff: false,
        localOffEpoch: null,
      });
    }
    return sessions.get(sid);
  }

  function ensureLoaded(rt, cfg) {
    if (!rt.loaded) {
      const rec = readState(ROOT, rt.sid);
      rt.record = rec;
      rt.pendingReminder = restorePending(rec, cfg);
      rt.counts = blankCounts();
      if (rec) {
        Object.assign(rt.counts, normalizeCounts(rec.counts));
        rt.lastOutcome = typeof rec.lastOutcome === "string" ? rec.lastOutcome : "idle";
        rt.lastTurnSeq = Math.max(rec.processedSeq || 0, rec.lastEvalSeq || 0);
      }
      rt.loaded = true;
      rt.configEpoch = cfg.epoch;
      rt.buffer = [];
      rt.turnCounter = 0;
      return;
    }
    if (rt.configEpoch !== cfg.epoch) {
      // Config epoch changed (manage off/on/config): invalidate transient reminder/evals,
      // keep persisted goal record. A disarmed record is re-armed on epoch change.
      abortInflight(rt, cfg, false);
      abortPrecheck(rt);
      rt.pendingReminder = null;
      clearPersistedPending(rt);
      rt.correctionPending = null;
      rt.runHadReminder = false;
      rt.runInvalid = true;
      rt.settledTurn = null;
      rt.configEpoch = cfg.epoch;
      rt.localOff = false;
      rt.localOffEpoch = null;
      if (rt.record && rt.record.disarmed === true && rt.record.epoch !== cfg.epoch) {
        rt.record.disarmed = false;
        rt.record.lastOutcome = "rearmed_epoch";
        rt.lastOutcome = "rearmed_epoch";
        persist(rt, cfg);
      }
    }
  }

  function abortInflight(rt, cfg, persistCount) {
    if (!rt.inflight) return;
    const ev = rt.inflight;
    rt.inflight = null;
    rt.counts.staleDropped += 1;
    rt.lastOutcome = "stale_dropped";
    try {
      ev.controller.abort();
    } catch { /* ignore */ }
    ev.material = null;
    if (persistCount !== false && rt.record) {
      rt.record.counts = { ...rt.counts };
      rt.record.lastOutcome = rt.lastOutcome;
      persist(rt, cfg || { epoch: rt.configEpoch });
    }
  }

  function dropPending(rt, reason) {
    if (!rt.pendingReminder) return;
    rt.pendingReminder = null;
    clearPersistedPending(rt);
    rt.counts.staleDropped += 1;
    if (reason) rt.lastOutcome = reason;
  }

  function restorePending(rec, cfg) {
    if (!rec || !isPlainObject(rec.pendingReminder)) return null;
    const p = rec.pendingReminder;
    if (p.epoch !== cfg.epoch || p.revision !== rec.revision) return null;
    const task = findTask(rec, p.taskId);
    if (!task || task.state !== "active") return null;
    if (task.goal.text !== p.goal) return null;
    if (JSON.stringify(task.decisions) !== JSON.stringify(p.decisions)) return null;
    return {
      evalSeq: p.evalSeq,
      revision: p.revision,
      taskId: p.taskId,
      goal: p.goal,
      decisions: p.decisions.slice(),
      epoch: p.epoch,
      armedAt: p.armedAt,
    };
  }

  // Clears only the persisted pending reminder without bumping the record
  // revision (the precheck contract binds pending to the current revision).
  function clearPersistedPending(rt) {
    if (!rt.record || !rt.record.pendingReminder) return false;
    rt.record.pendingReminder = null;
    return writeState(ROOT, rt.sid, rt.record);
  }

  function abortPrecheck(rt) {
    if (!rt.precheck) return;
    const p = rt.precheck;
    rt.precheck = null;
    try { p.controller.abort(); } catch { /* ignore */ }
  }

  function newBaseRecord(rt, cfg) {
    return {
      schema: 2, root: ROOT, sessionId: rt.sid, epoch: cfg.epoch,
      updatedAt: new Date().toISOString(), revision: 0, tasks: [],
      lastEvalSeq: 0, processedSeq: 0, counts: { ...rt.counts },
      disarmed: false, lastOutcome: rt.lastOutcome, pendingReminder: null,
    };
  }
  function findTask(rec, taskId) {
    if (!rec || !Array.isArray(rec.tasks)) return null;
    return rec.tasks.find((t) => t.id === taskId) || null;
  }
  function firstActive(rec) {
    if (!rec || !Array.isArray(rec.tasks)) return null;
    return rec.tasks.find((t) => t.state === "active") || null;
  }

  function persist(rt, cfg) {
    if (!rt.record) return false;
    rt.record.root = ROOT;
    rt.record.sessionId = rt.sid;
    rt.record.epoch = cfg && cfg.epoch ? cfg.epoch : rt.record.epoch;
    rt.record.updatedAt = new Date().toISOString();
    rt.record.revision = (rt.record.revision || 0) + 1;
    rt.record.counts = { ...rt.counts };
    rt.record.lastOutcome = rt.lastOutcome;
    const ok = writeState(ROOT, rt.sid, rt.record);
    return ok;
  }

  function gate(ctx) {
    const sid = sidOf(ctx);
    if (!safeSid(sid)) return null;
    const cfg = loadConfig(ROOT);
    const existing = sessions.get(sid);
    if (!cfg.valid || cfg.enabled !== true || !isAllowed(cfg, sid)) {
      if (existing) {
        abortInflight(existing, cfg, false);
        abortPrecheck(existing);
        existing.pendingReminder = null;
        clearPersistedPending(existing);
        existing.correctionPending = null;
        existing.activeRun = false;
        existing.currentRunInput = null;
        existing.settledTurn = null;
        existing.runInvalid = true;
      }
      return null;
    }
    const rt = getRt(sid);
    ensureLoaded(rt, cfg);
    if (rt.localOff) {
      if (rt.localOffEpoch !== cfg.epoch) {
        rt.localOff = false;
        rt.localOffEpoch = null;
      } else {
        abortInflight(rt, cfg, false);
        abortPrecheck(rt);
        rt.pendingReminder = null;
        rt.correctionPending = null;
        return null;
      }
    }
    return { sid, cfg, rt };
  }

  function resetRunFlags(rt) {
    rt.activeRun = false;
    rt.currentRunInput = null;
    rt.runInputAvailable = false;
    rt.runIsNatural = false;
    rt.runHadTool = false;
    rt.runHadReminder = false;
    rt.runInvalid = false;
    rt.runRequested = false;
    rt.settledTurn = null;
  }

  function isEvalCurrent(rt, ev) {
    if (!rt || rt.inflight !== ev) return false;
    if (!ev.controller || ev.controller.signal.aborted) return false;
    const cfg = loadConfig(ROOT);
    if (!cfg.valid || cfg.enabled !== true || !isAllowed(cfg, rt.sid)) return false;
    if (cfg.epoch !== ev.epoch) return false;
    if (rt.localOff) return false;
    if (rt.record) {
      if (rt.record.disarmed === true) return false;
      if ((rt.record.revision || 0) !== ev.baseRevision) return false;
      if (!rt.record.tasks || !rt.record.tasks.some((t) => t.state === "active")) return false;
    } else if (ev.baseRevision !== 0) {
      return false;
    }
    return true;
  }

  function markStale(rt, cfg) {
    rt.counts.staleDropped += 1;
    rt.lastOutcome = "stale_dropped";
    if (rt.record) {
      rt.record.counts = { ...rt.counts };
      rt.record.lastOutcome = rt.lastOutcome;
      persist(rt, cfg || { epoch: rt.configEpoch });
    }
  }

  function retryableRecord(rec) {
    return Boolean(rec && rec.disarmed === true && rec.lastError && rec.lastError.recoverable === true
      && (rec.errorStreak || 0) < 3 && !rec.lastError.auth);
  }

  function disarm(rt, cfg, err, stage) {
    rt.inflight = null;
    abortPrecheck(rt);
    rt.pendingReminder = null;
    rt.correctionPending = null;
    rt.counts.errors += 1;
    rt.lastOutcome = "error_disarmed";
    if (!rt.record) rt.record = newBaseRecord(rt, cfg);
    const prev = rt.record;
    const streak = Math.min(999, (prev.errorStreak || 0) + 1);
    const stageName = stage || (err && err.detail && err.detail.stage) || "guard";
    const diag = recordError(ROOT, rt.sid, err || Object.assign(new Error("error_disarmed"), { code: "error_disarmed" }), stageName, {
      event: "error", disarmed: true, errorStreak: streak,
      nextAction: streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn",
    });
    const effectiveNext = (!diag.recoverable || diag.auth) ? "manual_check_or_goalguard-retry"
      : (streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn");
    diag.nextAction = effectiveNext;
    prev.disarmed = true;
    prev.pendingReminder = null;
    prev.lastOutcome = "error_disarmed";
    prev.errorStreak = streak;
    prev.lastError = sanitizeDiagnosticFields({ ...diag, event: "error", disarmed: true, errorStreak: streak, nextAction: effectiveNext });
    prev.lastRecovery = typeof prev.lastRecovery === "string" ? prev.lastRecovery : null;
    persist(rt, cfg);
  }

  function applyResult(rt, cfg, ev, result, score) {
    const nowIso = new Date().toISOString();
    const lastSeq = ev.batchSeqs.length > 0 ? ev.batchSeqs[ev.batchSeqs.length - 1] : 0;
    const lastUser = ev.lastUser || ev.material.user;
    const sourceUser = lastUser.slice(0, LIMITS.sourceUser);
    if (!rt.record) rt.record = newBaseRecord(rt, cfg);
    const rec = rt.record;
    rt.counts.maintains += 1;
    if (result.deviated === true) rt.counts.deviated += 1;
    let shouldArm = false;
    if (!ev.oldGoal) {
      rec.goal = {
        text: result.goal,
        provenance: "user",
        sourceUser,
        establishedAt: nowIso,
        seq: lastSeq,
      };
      rec.decisions = result.decisions.slice();
      if (result.action === "pause") rec.state = "paused";
      else if (result.action === "withdraw") rec.state = "withdrawn";
      else rec.state = "active";
      if (result.action === "branch" && result.branch) {
        rec.branches.push({ text: result.branch, provenance: "user", at: nowIso });
      }
      rt.lastOutcome = "goal_established";
    } else {
      if (result.action === "keep") {
        rt.lastOutcome = "kept";
      } else if (result.action === "modify") {
        rec.goal = {
          text: result.goal,
          provenance: "user",
          sourceUser,
          establishedAt: rec.goal ? rec.goal.establishedAt : nowIso,
          seq: lastSeq,
        };
        rec.decisions = result.decisions.slice();
        rt.lastOutcome = "modified";
      } else if (result.action === "branch") {
        rec.goal = {
          text: result.goal,
          provenance: "user",
          sourceUser,
          establishedAt: rec.goal ? rec.goal.establishedAt : nowIso,
          seq: lastSeq,
        };
        rec.decisions = result.decisions.slice();
        if (rec.branches.length < LIMITS.branches) {
          rec.branches.push({ text: result.branch, provenance: "user", at: nowIso });
        }
        rt.lastOutcome = "branched";
      } else if (result.action === "pause") {
        rec.state = "paused";
        rt.lastOutcome = "paused";
      } else if (result.action === "withdraw") {
        rec.state = "withdrawn";
        rt.lastOutcome = "withdrawn";
      }
      if (result.deviated === true && score !== null && score >= cfg.threshold
        && rec.state === "active" && rec.goal) {
        shouldArm = true;
      }
    }
    rec.lastEvalSeq = Math.max(rec.lastEvalSeq || 0, ev.token);
    rec.processedSeq = Math.max(rec.processedSeq || 0, lastSeq);
    rec.disarmed = false;
    rt.turnCounter = 0;
    rt.pendingReminder = null;
    rt.correctionPending = null;
    if (shouldArm && rec.state === "active" && rec.goal) {
      rt.counts.remindersArmed += 1;
      rt.lastOutcome = "reminder_ready";
    }
    const nextRevision = (rec.revision || 0) + 1;
    const pending = shouldArm && rec.state === "active" && rec.goal ? {
      evalSeq: ev.token,
      revision: nextRevision,
      goal: rec.goal.text,
      decisions: rec.decisions.slice(),
      epoch: cfg.epoch,
      armedAt: Date.now(),
    } : null;
    rec.pendingReminder = pending;
    // Single persist so the armed reminder binds to the resulting revision.
    persist(rt, cfg);
    rt.pendingReminder = pending;
  }

  function scheduleEvaluation(g, batch, ctx) {
    if (!batch || batch.length === 0) return;
    const { rt, cfg } = g;
    abortInflight(rt, cfg, false);
    abortPrecheck(rt);
    rt.correctionPending = null;
    const oldGoal = Boolean(rt.record && rt.record.goal && rt.record.goal.text);
    const baseRevision = rt.record ? rt.record.revision || 0 : 0;
    const baseGoal = oldGoal ? rt.record.goal.text : "";
    const baseDecisions = oldGoal ? rt.record.decisions.slice() : [];
    const material = buildBatchMaterial(baseGoal, baseDecisions, batch);
    const token = Math.max(rt.record ? rt.record.lastEvalSeq || 0 : 0, rt.lastTurnSeq, 0) + 1;
    const controller = new AbortController();
    const ev = {
      token,
      controller,
      epoch: cfg.epoch,
      baseRevision,
      oldGoal,
      material,
      batchSeqs: batch.map((t) => t.seq),
      lastUser: batch[batch.length - 1].user,
      stage: oldGoal ? "screen" : "maintain",
    };
    rt.inflight = ev;
    rt.buffer = [];
    rt.counts.evals += 1;
    rt.lastOutcome = "evaluating";
    const registry = ctx && ctx.modelRegistry;
    ev.promise = Promise.resolve()
      .then(async () => {
        if (!isEvalCurrent(rt, ev)) return;
        let score = null;
        if (oldGoal) {
          const s = await screen(registry, {
            goal: material.goal,
            decisions: material.decisions.slice(),
            user: material.user,
            answer: material.answer,
          }, controller.signal);
          if (!isEvalCurrent(rt, ev)) return;
          if (!isInt(s, 0, 100)) throw Object.assign(new Error("invalid_screen_score"), { code: "invalid_screen_score" });
          score = s;
          rt.counts.screened += 1;
          ev.stage = "maintain";
        }
        const rawResult = await maintain(registry, material, controller.signal);
        if (!isEvalCurrent(rt, ev)) return;
        const result = validateMaintainResult(rawResult);
        rt.inflight = null;
        ev.material = null;
        applyResult(rt, cfg, ev, result, score);
      })
      .catch((err) => {
        if (rt.inflight !== ev) return;
        if (ev.controller.signal.aborted) {
          rt.inflight = null;
          rt.counts.staleDropped += 1;
          rt.lastOutcome = "stale_dropped";
          if (rt.record) {
            rt.record.counts = { ...rt.counts };
            rt.record.lastOutcome = rt.lastOutcome;
            persist(rt, cfg);
          }
          return;
        }
        ev.material = null;
        disarm(rt, cfg, err, ev.stage === "screen" ? "guard_screen" : "guard_maintain");
      });
  }

  function markGuardSuccess(rt, cfg) {
    try {
      const cur = readState(ROOT, rt.sid) || rt.record;
      if (!cur) return cur;
      const hadError = (cur.errorStreak || 0) > 0 || cur.disarmed === true;
      if (!hadError) { rt.record = cur; return cur; }
      cur.disarmed = false;
      cur.errorStreak = 0;
      const nowIso = new Date().toISOString();
      cur.lastRecovery = nowIso;
      cur.updatedAt = nowIso;
      cur.revision = (cur.revision || 0) + 1;
      writeState(ROOT, rt.sid, cur);
      rt.record = cur;
      recordDiagnostic(ROOT, rt.sid, {
        event: "recovery_success", stage: "guard", reason: "success", code: "ok",
        disarmed: false, errorStreak: 0, recoverable: true, nextAction: "none",
        message: "guard_turn_completed_successfully",
      });
      return cur;
    } catch { return rt.record; }
  }

  async function finishSharedTurn(g, cfgToken, rt, token, res) {
    if (!rt.sharedEval || rt.sharedEval.token !== token) return;
    const registry = rt.sharedEval.registry;
    rt.sharedEval = null;
    const cfgNow = loadConfig(ROOT);
    const tokenLive = () => rt.inputSeq === token.inputSeq && rt.runSeq === token.runSeq
      && cfgNow.epoch === token.epoch && cfgNow.valid && cfgNow.enabled === true && isAllowed(cfgNow, rt.sid);
    if (!tokenLive() || (res && (res.reason === "aborted" || res.reason === "epoch_changed"))) {
      rt.counts.staleDropped += 1; rt.lastOutcome = "stale_dropped"; return;
    }
    if (!res || res.ok !== true) {
      if (res && (res.reason === "not_allowed" || res.reason === "disarmed" || res.reason === "paused" || res.reason === "withdrawn" || res.reason === "completed")) {
        rt.lastOutcome = res.reason; return;
      }
      rt.lastOutcome = "error_disarmed";
      rt.record = readState(ROOT, rt.sid) || rt.record;
      if (rt.record) rt.counts = normalizeCounts(rt.record.counts);
      return;
    }
    if (res.action === "none" || !res.primaryId) {
      rt.lastOutcome = res.action === "none" ? "no_task" : (res.outcome || "kept");
      rt.record = readState(ROOT, rt.sid) || res.record || rt.record;
      rt.record = markGuardSuccess(rt, cfgNow) || rt.record;
      if (rt.record) rt.counts = normalizeCounts(rt.record.counts);
      return;
    }
    // Maintain-time record/task decides sampling eligibility; End may race to
    // mark the task waiting (judge stop) right after maintain. That race must
    // not lose the sample count, screen or arm; paused/withdrawn/completed
    // still block screen/review/arm.
    const resultRec = res.record || readState(ROOT, rt.sid);
    const resultTask = resultRec ? findTask(resultRec, res.primaryId) : null;
    if (!resultTask) { rt.lastOutcome = "state_missing"; return; }
    const before = readState(ROOT, rt.sid) || resultRec;
    let counts = normalizeCounts(before.counts);
    let sampled = false;
    if (res.hadTasksBefore === true && resultTask.state === "active") {
      counts.sampleTurns += 1;
      sampled = counts.sampleTurns % cfgNow.every === 0;
    }
    let fresh = readState(ROOT, rt.sid);
    let freshTask = fresh ? findTask(fresh, res.primaryId) : null;
    if (!tokenLive() || !fresh || !freshTask) {
      rt.record = fresh || before;
      rt.counts = normalizeCounts(rt.record.counts);
      rt.lastOutcome = "stale_dropped"; rt.counts.staleDropped += 1; return;
    }
    const blockedState = ["paused", "withdrawn", "completed"].includes(freshTask.state);
    const raceWaiting = freshTask.state === "waiting" && resultTask.state === "active";
    const stateUsable = freshTask.state === "active" || raceWaiting;
    if (blockedState || (freshTask.state === "active" && freshTask.revision !== resultTask.revision && !raceWaiting)) {
      // Task was paused/withdrawn/completed or changed by another path: only
      // persist the sample count into counts, never screen/arm/overwrite state.
      rt.record = fresh;
      counts.lastOutcome = undefined;
      delete counts.lastOutcome;
      rt.counts = counts;
      rt.record.counts = { ...counts };
      rt.record.lastOutcome = rt.lastOutcome = res.outcome || "kept";
      rt.record.pendingReminder = null;
      writeState(ROOT, rt.sid, rt.record);
      return;
    }
    let score = null; let reviewed = false; let reviewOk = false;
    if (sampled && stateUsable) {
      try {
        const baseMat = { goal: freshTask.goal.text, decisions: freshTask.decisions.slice(), user: token.user, answer: token.answer };
        const s = await screen(registry, baseMat, new AbortController().signal);
        if (!isInt(s, 0, 100)) throw Object.assign(new Error("invalid_screen_score"), { code: "invalid_screen_score" });
        score = s; counts.screened += 1;
        if (score >= cfgNow.threshold) {
          if (typeof reviewFn !== "function") throw new Error("review_unavailable");
          counts.reviews += 1;
          const rv = await reviewFn(registry, baseMat, new AbortController().signal);
          reviewed = true;
          reviewOk = rv === true || Boolean(rv && rv.review === true);
        }
      } catch (err) {
        const cur = readState(ROOT, rt.sid) || fresh;
        const stageName = (err && err.detail && err.detail.stage) || (counts.reviews > 0 ? "guard_review" : "guard_screen");
        const streak = Math.min(999, (cur.errorStreak || 0) + 1);
        const diag = recordError(ROOT, rt.sid, err, stageName, { event: "error", disarmed: true, errorStreak: streak,
          nextAction: streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn" });
        const effectiveNext = (!diag.recoverable || diag.auth) ? "manual_check_or_goalguard-retry"
          : (streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn");
        diag.nextAction = effectiveNext;
        cur.disarmed = true; cur.lastOutcome = "error_disarmed";
        cur.errorStreak = streak;
        cur.lastError = sanitizeDiagnosticFields({ ...diag, event: "error", disarmed: true, errorStreak: streak, nextAction: effectiveNext });
        const cc = normalizeCounts(cur.counts);
        cc.errors += 1; cc.sampleTurns = Math.max(cc.sampleTurns, counts.sampleTurns);
        cc.screened = Math.max(cc.screened, counts.screened);
        cc.reviews = Math.max(cc.reviews, counts.reviews);
        cur.counts = cc;
        cur.pendingReminder = null;
        rt.record = cur; rt.counts = cc; rt.lastOutcome = "error_disarmed";
        writeState(ROOT, rt.sid, cur);
        return;
      }
    }
    fresh = readState(ROOT, rt.sid) || fresh;
    freshTask = findTask(fresh, res.primaryId) || freshTask;
    if (!tokenLive()) { rt.counts.staleDropped += 1; rt.lastOutcome = "stale_dropped"; return; }
    const endBlocked = ["paused", "withdrawn", "completed"].includes(freshTask.state);
    // Screen/review succeeded (or sampling not needed) and this turn is not a
    // blocked/state early exit: the whole evaluation succeeded, so reset any
    // prior consecutive-error streak and record recovery_success.
    if (!endBlocked) fresh = markGuardSuccess(rt, cfgNow) || fresh;
    rt.record = fresh;
    rt.counts = normalizeCounts(fresh.counts);
    rt.counts.sampleTurns = Math.max(rt.counts.sampleTurns, counts.sampleTurns);
    rt.counts.screened = Math.max(rt.counts.screened, counts.screened);
    rt.counts.reviews = Math.max(rt.counts.reviews, counts.reviews);
    const deviated = Array.isArray(res.deviatedIds) ? res.deviatedIds.includes(res.primaryId) : res.deviated === true;
    const shouldArm = sampled && stateUsable && !endBlocked && reviewed && reviewOk && deviated
      && score !== null && score >= cfgNow.threshold;
    if (shouldArm) {
      rt.counts.remindersArmed += 1;
      rt.lastOutcome = "reminder_ready";
      rt.record.revision = (rt.record.revision || 0) + 1;
      rt.record.updatedAt = new Date().toISOString();
      rt.record.lastOutcome = rt.lastOutcome;
      rt.record.counts = { ...rt.counts };
      rt.pendingReminder = {
        evalSeq: rt.record.lastEvalSeq, revision: rt.record.revision,
        taskId: freshTask.id, goal: freshTask.goal.text, decisions: freshTask.decisions.slice(),
        epoch: cfgNow.epoch, armedAt: Date.now(),
      };
      rt.record.pendingReminder = rt.pendingReminder;
      writeState(ROOT, rt.sid, rt.record);
    } else {
      rt.lastOutcome = sampled
        ? (score !== null && score < cfgNow.threshold ? "screen_low"
          : (reviewed ? (reviewOk ? "review_deviated" : "review_reject") : "screen_no_review"))
        : (res.outcome || "kept");
      rt.record.lastOutcome = rt.lastOutcome;
      rt.record.counts = { ...rt.counts };
      rt.record.pendingReminder = null;
      writeState(ROOT, rt.sid, rt.record);
    }
  }

  function startSharedTurn(g, ctx, settled) {
    const { rt } = g;
    if (!settled) return;
    const cfgNow = loadConfig(ROOT);
    if (!cfgNow.valid || cfgNow.enabled !== true || !isAllowed(cfgNow, rt.sid)) return;
    if (rt.record && rt.record.epoch === cfgNow.epoch && rt.record.disarmed === true && !retryableRecord(rt.record)) {
      rt.lastOutcome = "disarmed";
      return;
    }
    if (rt.lastMaintainedInputSeq === rt.inputSeq) {
      rt.lastOutcome = "continuation_turn_skipped";
      return;
    }
    const check = validateTurnText(settled.user, settled.answer);
    if (!check.ok) { rt.lastOutcome = check.reason; return; }
    rt.lastMaintainedInputSeq = rt.inputSeq;
    if (rt.sharedEval) {
      try { cancelSharedTurn(ROOT, rt.sid, rt.sharedEval.user, rt.sharedEval.answer); } catch { /* ignore */ }
      rt.sharedEval = null;
    }
    const token = { inputSeq: rt.inputSeq, runSeq: rt.runSeq, epoch: cfgNow.epoch, user: settled.user, answer: settled.answer };
    rt.lastOutcome = "evaluating";
    let promise;
    try {
      promise = runSharedMaintain({
        root: ROOT, sid: rt.sid, user: settled.user, answer: settled.answer,
        registry: ctx && ctx.modelRegistry, screen, maintain,
      });
    } catch (err) {
      recordError(ROOT, rt.sid, err, "shared_maintain", { event: "error", reason: "maintain_error", code: "maintain_error" });
      promise = Promise.resolve({ ok: false, reason: "maintain_error", error: true });
    }
    rt.sharedEval = { ...token, token, user: settled.user, answer: settled.answer, promise, registry: ctx && ctx.modelRegistry };
    promise.then((res) => {
      finishSharedTurn(g, cfgNow, rt, token, res).catch(() => { /* fail closed */ });
    }).catch(() => {});
  }

  function onSessionStart(ctx) {
    const g = gate(ctx);
    if (!g) return;
  }

  function onInput(event, ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt, cfg } = g;
    rt.inputSeq += 1;
    const inputSeq = rt.inputSeq;
    // A new input always invalidates any prior pending reminder/precheck and
    // any in-flight evaluation; an armed deviation reminder is downgraded to a
    // correctionPending marker that must pass the incoming precheck first.
    abortPrecheck(rt);
    rt.correctionPending = null;
    if (rt.sharedEval) {
      try { cancelSharedTurn(ROOT, rt.sid, rt.sharedEval.user, rt.sharedEval.answer); } catch { /* ignore */ }
      rt.sharedEval = null;
    }
    if (rt.inflight) abortInflight(rt, cfg, true);
    const source = event && event.source;
    const hasText = event && typeof event.text === "string";
    const text = hasText ? event.text : "";
    const images = Array.isArray(event && event.images) && event.images.length > 0;
    const pure = (source === "interactive" || source === "rpc")
      && hasText
      && text.trim().length > 0
      && !text.trim().startsWith("/")
      && !images;
    const droppedPending = rt.pendingReminder;
    rt.pendingReminder = null;
    clearPersistedPending(rt);
    if (rt.activeRun) {
      rt.runInvalid = true;
      // A new natural input during an active run must be available for the
      // next run's single maintenance, while this run is superseded.
      if (pure) {
        rt.currentRunInput = { text, source, seq: inputSeq, pure: true };
        rt.runInputAvailable = true;
      } else {
        rt.currentRunInput = null;
        rt.runInputAvailable = false;
      }
      rt.settledTurn = null;
      if (droppedPending) {
        rt.counts.staleDropped += 1;
        rt.lastOutcome = "reminder_dropped";
      }
      return;
    }
    if (!pure) {
      rt.currentRunInput = null;
      rt.runInputAvailable = false;
      rt.settledTurn = null;
      if (droppedPending) {
        rt.counts.staleDropped += 1;
        rt.lastOutcome = "reminder_dropped";
      }
      return;
    }
    const dpTask = droppedPending && rt.record ? findTask(rt.record, droppedPending.taskId) : null;
    if (droppedPending && rt.record && dpTask && dpTask.state === "active"
      && rt.record.disarmed !== true && droppedPending.epoch === cfg.epoch
      && droppedPending.revision === rt.record.revision
      && droppedPending.goal === dpTask.goal.text
      && JSON.stringify(droppedPending.decisions) === JSON.stringify(dpTask.decisions)) {
      rt.correctionPending = {
        revision: droppedPending.revision,
        taskId: droppedPending.taskId,
        goal: droppedPending.goal,
        decisions: droppedPending.decisions.slice(),
        epoch: cfg.epoch,
        sid: rt.sid,
      };
      rt.lastOutcome = "correction_pending";
    } else if (droppedPending) {
      rt.counts.staleDropped += 1;
      rt.lastOutcome = "reminder_dropped";
    }
    rt.currentRunInput = { text, source, seq: inputSeq, pure: true };
    rt.runInputAvailable = true;
    rt.settledTurn = null;
  }

  function onAgentStart(ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt } = g;
    rt.activeRun = true;
    rt.runSeq += 1;
    rt.runHadTool = false;
    rt.runHadReminder = false;
    rt.runInvalid = false;
    rt.runRequested = false;
    rt.settledTurn = null;
    // Only a run started from a new natural input (inputSeq generation) may
    // maintain/evaluate. End's native continue runs and other internal runs
    // have no new input and must not trigger a second maintenance for the
    // same natural input. Keep pending reminders for the next natural turn.
    if (!rt.currentRunInput || rt.runInputAvailable !== true) {
      rt.runIsNatural = false;
      rt.runInvalid = true;
      return;
    }
    rt.runInputAvailable = false;
    rt.runIsNatural = true;
    // Waiting/paused/withdrawn records can be resumed by this turn's shared
    // maintain (End waiting race included); only a disarmed record blocks.
    if (rt.record && rt.record.disarmed === true && !retryableRecord(rt.record)) {
      rt.runInvalid = true;
      rt.correctionPending = null;
      dropPending(rt, "reminder_dropped");
    }
  }

  function onToolActivity(ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt } = g;
    if (!rt.activeRun) return;
    // Tool turns are no longer invalidated; visible text is still collected at settle.
    rt.runHadTool = true;
  }

  function onBeforeSettle(event, ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt } = g;
    if (!rt.activeRun || rt.runInvalid || !rt.currentRunInput) return;
    if (!event || event.outcome !== "completed") return;
    if (rt.runHadReminder) return;
    if (!rt.runIsNatural || rt.lastMaintainedInputSeq === rt.currentRunInput.seq) {
      rt.runInvalid = true;
      rt.settledTurn = null;
      rt.lastOutcome = "continuation_turn_skipped";
      return;
    }
    if (hasInjectedContinuation(event)) {
      rt.runInvalid = true;
      rt.settledTurn = null;
      rt.lastOutcome = "continuation_turn_skipped";
      return;
    }
    const boundary = extractBoundary(event, rt.currentRunInput.text);
    if (!boundary) return;
    rt.settledTurn = {
      runSeq: rt.runSeq,
      inputSeq: rt.currentRunInput.seq,
      user: boundary.user,
      answer: boundary.answer,
    };
    startSharedTurn(g, ctx, rt.settledTurn);
  }

  function onAgentSettled(event, ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt, cfg } = g;
    const run = {
      runSeq: rt.runSeq,
      input: rt.currentRunInput,
      hadTool: rt.runHadTool,
      hadReminder: rt.runHadReminder,
      invalid: rt.runInvalid,
      settled: rt.settledTurn,
    };
    resetRunFlags(rt);
    abortPrecheck(rt);
    rt.correctionPending = null;
    // Do not drop an armed pending reminder here: internal/non-natural runs
    // must leave it for the next natural user turn.
    if (event && event.aborted === true) {
      if (rt.inflight) abortInflight(rt, cfg, true);
      rt.lastOutcome = "aborted";
      if (rt.record) {
        rt.record.lastOutcome = rt.lastOutcome;
        rt.record.counts = { ...rt.counts };
        persist(rt, cfg);
      }
      return;
    }
    if (run.hadReminder) {
      rt.lastOutcome = "reminder_turn_skipped";
      if (rt.record) {
        rt.record.lastOutcome = rt.lastOutcome;
        rt.record.counts = { ...rt.counts };
        persist(rt, cfg);
      }
      return;
    }
    if (run.invalid || !run.input || !run.settled) return;
    if (run.settled.runSeq !== run.runSeq || run.settled.inputSeq !== run.input.seq) return;
    if (rt.record && rt.record.disarmed === true) {
      rt.lastOutcome = "disarmed";
      return;
    }
    if (rt.record && rt.record.tasks && rt.record.tasks.length > 0 && !firstActive(rt.record)) {
      const t = rt.record.tasks[rt.record.tasks.length - 1];
      rt.lastOutcome = `record_${t.state}`;
      return;
    }
    // Turn maintenance is triggered once in onBeforeSettle via the shared
    // turn-maintain coordinator (deduped with End); nothing to schedule here.
  }

  function onContextWithSystem(event, ctx) {
    const g = gate(ctx);
    if (!g) return undefined;
    const { rt, cfg } = g;
    if (!rt.activeRun) return undefined;
    if (hasInjectedContinuation(event)) {
      rt.runInvalid = true;
      rt.settledTurn = null;
      rt.correctionPending = null;
      rt.lastOutcome = "continuation_turn_skipped";
      return undefined;
    }
    if (rt.runRequested) return undefined;
    rt.runRequested = true;
    if (!rt.correctionPending) return undefined;
    const cp = rt.correctionPending;
    rt.correctionPending = null;
    if (!rt.currentRunInput || rt.runInvalid || rt.runHadReminder) return undefined;
    const cpt = rt.record ? findTask(rt.record, cp.taskId) : null;
    if (!rt.record || !cpt || cpt.state !== "active" || rt.record.disarmed === true) {
      return undefined;
    }
    if (cp.revision !== rt.record.revision || cp.goal !== cpt.goal.text
      || JSON.stringify(cp.decisions) !== JSON.stringify(cpt.decisions)) {
      return undefined;
    }
    const messages = event && Array.isArray(event.messages) ? event.messages : null;
    if (!validateInjectionMessages(messages, rt.currentRunInput.text)) return undefined;
    const controller = new AbortController();
    const token = {
      controller,
      inputSeq: rt.currentRunInput.seq,
      epoch: cfg.epoch,
      revision: cp.revision,
    };
    rt.precheck = token;
    const registry = ctx && ctx.modelRegistry;
    const live = () => {
      const lt = rt.record ? findTask(rt.record, cp.taskId) : null;
      return rt.activeRun && rt.currentRunInput && rt.currentRunInput.seq === token.inputSeq
        && !rt.runInvalid && !rt.runHadReminder
        && rt.record && lt && lt.state === "active" && rt.record.disarmed !== true
        && rt.record.revision === cp.revision && lt.goal.text === cp.goal
        && JSON.stringify(lt.decisions) === JSON.stringify(cp.decisions);
    };
    const current = () => rt.precheck === token && !controller.signal.aborted && live();
    return (async () => {
      if (!incomingCheck) {
        rt.precheck = null;
        rt.lastOutcome = "precheck_unavailable";
        return undefined;
      }
      const cfgNow = loadConfig(ROOT);
      if (!cfgNow.valid || cfgNow.enabled !== true || !isAllowed(cfgNow, rt.sid) || cfgNow.epoch !== cfg.epoch) {
        rt.precheck = null;
        return undefined;
      }
      if (!current()) {
        rt.precheck = null;
        return undefined;
      }
      let result;
      try {
        const raw = await incomingCheck(registry, {
          goal: cp.goal,
          decisions: cp.decisions.slice(),
          user: rt.currentRunInput.text,
        }, controller.signal);
        result = validateMaintainResult(raw);
      } catch (err) {
        if (rt.precheck !== token || controller.signal.aborted) return undefined;
        rt.precheck = null;
        // A precheck (incoming) failure must never disarm Guard or block the
        // user's answer: drop the reminder, keep the goal record, try again
        // next natural turn.
        try {
          const cur = rt.record || newBaseRecord(rt, cfg);
          rt.counts.errors += 1;
          rt.lastOutcome = "precheck_failed";
          const diag = recordError(ROOT, rt.sid, err, "incoming", {
            event: "error", disarmed: false, errorStreak: cur.errorStreak || 0,
            nextAction: "continue_without_reminder",
          });
          diag.nextAction = "continue_without_reminder";
          cur.lastOutcome = rt.lastOutcome;
          cur.counts = { ...rt.counts };
          cur.pendingReminder = null;
          cur.lastError = sanitizeDiagnosticFields({
            ...diag, event: "error", disarmed: false, errorStreak: cur.errorStreak || 0,
            nextAction: "continue_without_reminder",
          });
          rt.record = cur;
          persist(rt, cfg);
        } catch { /* never block the model request */ }
        return undefined;
      }
      if (rt.precheck !== token || controller.signal.aborted) return undefined;
      rt.precheck = null;
      if (!live()) return undefined;
      const cfgAfter = loadConfig(ROOT);
      if (!cfgAfter.valid || cfgAfter.enabled !== true || !isAllowed(cfgAfter, rt.sid) || cfgAfter.epoch !== cfg.epoch) {
        return undefined;
      }
      const rec = rt.record;
      const cpt2 = rec ? findTask(rec, cp.taskId) : null;
      if (!rec || !cpt2 || cpt2.state !== "active" || rec.revision !== cp.revision
        || cpt2.goal.text !== cp.goal || JSON.stringify(cpt2.decisions) !== JSON.stringify(cp.decisions)) {
        return undefined;
      }
      if (result.action === "keep") {
        if (!live()) return undefined;
        const fact = { role: "system", content: buildFactText(cp.goal, cp.decisions) };
        rt.runHadReminder = true;
        rt.counts.incoming += 1;
        rt.counts.remindersInjected += 1;
        rt.lastOutcome = "injected";
        rec.lastOutcome = rt.lastOutcome;
        rec.counts = { ...rt.counts };
        rec.pendingReminder = null;
        persist(rt, cfg);
        return { messages: [messages[0], fact, ...messages.slice(1)] };
      }
      const nowIso = new Date().toISOString();
      const userText = rt.currentRunInput.text;
      cpt2.revision += 1;
      cpt2.updatedAt = nowIso;
      if (result.action === "pause") {
        cpt2.state = "paused";
        rt.lastOutcome = "prechecked_paused";
      } else if (result.action === "withdraw") {
        cpt2.state = "withdrawn";
        rt.lastOutcome = "prechecked_withdrawn";
      } else if (result.action === "modify") {
        cpt2.goal = {
          text: result.goal, provenance: "user",
          sourceUser: userText.slice(0, LIMITS.sourceUser),
          establishedAt: cpt2.goal.establishedAt || nowIso,
        };
        cpt2.decisions = result.decisions.slice();
        rt.lastOutcome = "prechecked_modified";
      } else if (result.action === "branch") {
        cpt2.goal = {
          text: result.goal, provenance: "user",
          sourceUser: userText.slice(0, LIMITS.sourceUser),
          establishedAt: cpt2.goal.establishedAt || nowIso,
        };
        cpt2.decisions = result.decisions.slice();
        if (cpt2.branches.length < LIMITS.branches) {
          cpt2.branches.push({ text: result.branch, provenance: "user", at: nowIso });
        }
        rt.lastOutcome = "prechecked_branched";
      }
      rt.correctionPending = null;
      rt.counts.incoming += 1;
      rec.lastOutcome = rt.lastOutcome;
      rec.counts = { ...rt.counts };
      rec.pendingReminder = null;
      persist(rt, cfg);
      return undefined;
    })();
  }

  function onSessionShutdown() {
    for (const rt of sessions.values()) {
      if (rt.sharedEval) {
        try { cancelSharedTurn(ROOT, rt.sid, rt.sharedEval.user, rt.sharedEval.answer); } catch { /* ignore */ }
        rt.sharedEval = null;
      }
      if (rt.inflight) {
        const ev = rt.inflight;
        rt.inflight = null;
        try { ev.controller.abort(); } catch { /* ignore */ }
      }
      abortPrecheck(rt);
      rt.pendingReminder = null;
      rt.correctionPending = null;
      resetRunFlags(rt);
    }
  }

  async function flush(ctx) {
    const g = gate(ctx);
    if (!g) return;
    const { rt, cfg } = g;
    if (rt.sharedEval && rt.sharedEval.promise) {
      try { await rt.sharedEval.promise; } catch { /* handled inside */ }
      return;
    }
    if (rt.inflight || rt.buffer.length === 0) return;
    if (rt.record && (rt.record.disarmed === true || (!firstActive(rt.record) && rt.record.tasks && rt.record.tasks.length > 0))) return;
    const batch = rt.buffer.splice(0);
    rt.turnCounter = 0;
    scheduleEvaluation(g, batch, ctx);
    if (rt.inflight) {
      try {
        await rt.inflight.promise;
      } catch { /* handled inside */ }
    }
  }

  function status(ctx) {
    const sid = sidOf(ctx);
    const cfg = loadConfig(ROOT);
    const availability = {
      review: modelAvailableIn(ctx && ctx.modelRegistry, cfg.models && cfg.models.review, "chat"),
      decision: modelAvailableIn(ctx && ctx.modelRegistry, cfg.models && cfg.models.decision, "classifier"),
    };
    const base = {
      product: PRODUCT,
      version: VERSION,
      configValid: cfg.valid === true,
      configError: cfg.valid ? null : (cfg.error || "config_invalid"),
      enabled: cfg.valid === true && cfg.enabled === true,
      session: Boolean(sid),
      allowed: false,
      models: cfg.models || null,
      modelAvailability: availability,
      setupHint: setupHint(cfg, availability, sid),
      state: "noop",
      goal: null,
      decisions: [],
      disarmed: false,
      pendingReminder: false,
      correctionPending: false,
      inflight: null,
      processedSeq: 0,
      lastEvalSeq: 0,
      lastOutcome: "noop",
      counts: {},
    };
    if (!cfg.valid || cfg.enabled !== true || !isAllowed(cfg, sid)) return base;
    const rt = getRt(sid);
    ensureLoaded(rt, cfg);
    const rec = rt.record;
    const activeTask = rec && Array.isArray(rec.tasks) ? rec.tasks.find((t) => t.state === "active") : null;
    const anyTask = activeTask || (rec && Array.isArray(rec.tasks) && rec.tasks.length ? rec.tasks[rec.tasks.length - 1] : null);
    const st = rt.localOff ? "authorization_off" : (rec ? (activeTask ? "active" : (anyTask ? `record_${anyTask.state}` : "noop")) : "noop");
    return {
      ...base,
      allowed: true,
      state: st,
      goal: anyTask ? anyTask.goal.text : null,
      decisions: anyTask ? anyTask.decisions.slice() : [],
      tasks: rec && Array.isArray(rec.tasks) ? rec.tasks.map((t) => ({ id: t.id, state: t.state, revision: t.revision, checks: t.checks.length })) : [],
      disarmed: Boolean(rec && rec.disarmed === true),
      pendingReminder: Boolean(rt.pendingReminder),
      correctionPending: Boolean(rt.correctionPending),
      inflight: rt.inflight ? rt.inflight.stage : (rt.precheck ? "precheck" : null),
      processedSeq: rec ? rec.processedSeq : 0,
      lastEvalSeq: rec ? rec.lastEvalSeq : 0,
      lastOutcome: rt.lastOutcome,
      counts: { ...rt.counts },
      errorStreak: rec && Number.isInteger(rec.errorStreak) ? rec.errorStreak : 0,
      lastError: rec && rec.lastError ? sanitizeDiagnosticFields({ ...rec.lastError, event: "error" }) : readLastError(ROOT, sid),
      lastRecovery: rec && typeof rec.lastRecovery === "string" ? rec.lastRecovery : null,
      logPath: sid ? logPath(ROOT, sid) : null,
      recentEvents: sid ? readSessionDiagnostics(ROOT, sid, 3).map((x) => ({ ts: x.ts, event: x.event, stage: x.stage, reason: x.reason, code: x.code, httpStatus: x.httpStatus, timeout: x.timeout, parseFailure: x.parseFailure, disarmed: x.disarmed, errorStreak: x.errorStreak })) : [],
    };
  }

  function commandRevoke(ctx) {
    const g = gate(ctx);
    if (!g) return { ok: false, message: "Goal Guard 未启用或本会话未授权。" };
    const { rt } = g;
    abortInflight(rt, g.cfg, false);
    abortPrecheck(rt);
    rt.pendingReminder = null;
    rt.correctionPending = null;
    resetRunFlags(rt);
    rt.buffer = [];
    rt.turnCounter = 0;
    rt.record = null;
    rt.counts = blankCounts();
    rt.lastOutcome = "revoked";
    const file = stateFile(ROOT, rt.sid);
    if (file) {
      try { fs.unlinkSync(file); } catch { /* absent is fine */ }
    }
    return { ok: true, message: "GOAL-GUARD-REVOKED 已清除本会话目标记录并停止外发。" };
  }

  function commandAuthorize(raw, ctx) {
    const g = gate(ctx);
    if (!g) return { ok: false, message: "Goal Guard 未启用或本会话未授权。" };
    const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (text !== "off") {
      return { ok: false, message: "Goal Guard 由配置管理；仅兼容 /goalguard-authorize off 停止本会话外发。" };
    }
    const { rt, cfg } = g;
    abortInflight(rt, cfg, false);
    abortPrecheck(rt);
    rt.pendingReminder = null;
    rt.correctionPending = null;
    rt.localOff = true;
    rt.localOffEpoch = cfg.epoch;
    rt.lastOutcome = "authorization_off";
    if (rt.record) {
      rt.record.pendingReminder = null;
      rt.record.lastOutcome = rt.lastOutcome;
      rt.record.counts = { ...rt.counts };
      persist(rt, cfg);
    }
    return { ok: true, message: "GOAL-GUARD-AUTH-OFF 已停止本会话外发（保留目标记录，配置换 epoch 后可恢复）。" };
  }

  function commandRetry(ctx) {
    const g = gate(ctx);
    if (!g) return { ok: false, message: "Goal Guard 未启用或本会话未授权。" };
    const { rt, cfg } = g;
    abortInflight(rt, cfg, false);
    abortPrecheck(rt);
    rt.pendingReminder = null;
    rt.correctionPending = null;
    if (!rt.record) return { ok: false, message: "Goal Guard 无可重试会话记录。" };
    const prevError = rt.record.lastError ? sanitizeDiagnosticFields({ ...rt.record.lastError, event: "error" }) : null;
    rt.record.disarmed = false;
    rt.record.errorStreak = 0;
    rt.record.pendingReminder = null;
    rt.record.revision = (rt.record.revision || 0) + 1;
    rt.record.lastOutcome = "manual_retry";
    rt.record.lastError = prevError;
    rt.record.lastRecovery = new Date().toISOString();
    rt.lastOutcome = "manual_retry";
    persist(rt, cfg);
    try {
      recordDiagManual(rt.sid, prevError);
    } catch { /* best effort */ }
    return { ok: true, message: "GOAL-GUARD-RETRY 已清除停用状态，下一轮自然输入重新尝试（保留上次错误记录）。" };
  }
  function recordDiagManual(sid, prevError) {
    try {
      const { recordDiagnostic } = requireDiag();
      recordDiagnostic(ROOT, sid, {
        event: "manual_retry", stage: prevError ? prevError.stage : "guard", reason: "manual_retry",
        code: prevError ? prevError.code : "manual_retry", httpStatus: prevError ? prevError.httpStatus : null,
        disarmed: false, errorStreak: 0, recoverable: false, lastRecovery: new Date().toISOString(),
        nextAction: "next_natural_turn", message: "manual_retry",
      });
    } catch { /* best effort */ }
  }
  function requireDiag() { return { recordDiagnostic }; }

  return {
    onSessionStart,
    onInput,
    onAgentStart,
    onToolActivity,
    onBeforeSettle,
    onAgentSettled,
    onContextWithSystem,
    onSessionShutdown,
    flush,
    status,
    commandRevoke,
    commandAuthorize,
    commandRetry,
  };
}
