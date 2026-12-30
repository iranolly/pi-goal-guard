// Goal Guard shared natural-turn maintenance (single implementation for Guard + End).
// Schema 2 session record: tasks[] is authoritative (multi-task). Maintain runs
// once per new natural user turn (deduped in-process across Guard/End). Screen /
// independent review frequency belongs to Guard, not here. Transport maintain is
// injected (static review.ts import) or test override.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { sanitizeDiagnosticFields, recordError, recordDiagnostic } from "./diagnostics.mjs";

const MARKER_RE = /\[Goal fact\]/i;
const LIMITS = Object.freeze({
  goal: 300, decisions: 16, decision: 300, branch: 300, branches: 32,
  sourceUser: 200, user: 2000, answer: 4000, bytes: 32768, stateBytes: 1_000_000, checks: 24,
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
const COUNT_KEYS = ["turns", "evals", "screened", "reviews", "incoming", "maintains", "deviated",
  "sampleTurns", "remindersArmed", "remindersInjected", "staleDropped", "errors"];
const TASK_STATES = new Set(["active", "paused", "withdrawn", "completed", "waiting"]);
const CHECK_PREFIX_RE = /^(fields|file|min_bytes|sha256|contains|not_contains):\S/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function isInt(v, min, max) { return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max; }
function hasSensitive(t) { return SENSITIVE_RES.some((re) => re.test(t)); }
function samePath(a, b) {
  try { const ra = path.resolve(a), rb = path.resolve(b); return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb; }
  catch { return false; }
}
function safeSid(sid) { return typeof sid === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(sid) && !sid.includes(".."); }
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}
function checksumOf(payload) { return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex"); }
function nowIso() { return new Date().toISOString(); }
function capText(v, max) {
  const s = typeof v === "string" ? v : "";
  const clean = s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}
function normalizeCounts(raw) {
  const out = {};
  for (const k of COUNT_KEYS) out[k] = isInt(raw && raw[k], 0, Number.MAX_SAFE_INTEGER) ? raw[k] : 0;
  return out;
}
function normalizePendingReminder(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isInt(raw.evalSeq, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (!isInt(raw.revision, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (typeof raw.taskId !== "string" || !TASK_ID_RE.test(raw.taskId)) return null;
  if (typeof raw.goal !== "string" || !validGoalText(raw.goal)) return null;
  const decisions = validateDecisions(raw.decisions);
  if (decisions === null) return null;
  if (typeof raw.epoch !== "string" || raw.epoch.length === 0 || raw.epoch.length > 128) return null;
  if (!isInt(raw.armedAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  return {
    evalSeq: raw.evalSeq,
    revision: raw.revision,
    taskId: raw.taskId,
    goal: raw.goal.trim(),
    decisions,
    epoch: raw.epoch,
    armedAt: raw.armedAt,
  };
}
function validGoalText(t) {
  return typeof t === "string" && t.trim().length > 0 && t.length <= LIMITS.goal
    && !CONTROL_RE.test(t) && !MARKER_RE.test(t) && !hasSensitive(t);
}
function validateDecisions(arr) {
  if (!Array.isArray(arr) || arr.length > LIMITS.decisions) return null;
  const out = [];
  for (const d of arr) {
    if (typeof d !== "string" || d.trim().length === 0 || d.length > LIMITS.decision) return null;
    if (CONTROL_RE.test(d) || MARKER_RE.test(d)) return null;
    out.push(d.trim());
  }
  return out;
}
function validateChecks(arr) {
  if (!Array.isArray(arr) || arr.length > LIMITS.checks) return null;
  const out = [];
  for (const c of arr) {
    if (typeof c !== "string" || c.trim().length === 0 || c.length > 1200) return null;
    if (CONTROL_RE.test(c)) return null;
    const t = c.trim();
    // Keep structured-looking rules (any "prefix:...", including unknown
    // prefixes / bad values / overlong) as data so per-rule evaluation can
    // mark only that entry unrecognized; colonless non-rules remain a
    // maintain-schema error (existing T7 contract).
    if (!t.includes(":")) return null;
    out.push(t);
  }
  return out;
}

// ---------- boundary extraction / turn text validation (shared) ----------
function exactUserMessageText(message) {
  if (!message || message.role !== "user") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  let out = ""; let hasText = false;
  for (const block of content) {
    if (!block || typeof block !== "object") return null;
    if (block.type === "text" && typeof block.text === "string") { out += block.text; hasText = true; }
    else return null;
  }
  return hasText ? out : null;
}
function cleanVisibleFragment(raw) {
  const kept = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (MARKER_RE.test(line)) continue;
    if (/^\s*\[?(?:Goal fact)/i.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}
function joinVisibleFragments(fragments) {
  let out = ""; let last = "";
  for (const raw of fragments) {
    if (typeof raw !== "string") continue;
    const f = cleanVisibleFragment(raw);
    if (!f) continue;
    if (f === last || out.endsWith(f)) continue;
    if (last && f.startsWith(last)) {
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
export function extractTurnBoundary(event, expectedUser) {
  if (typeof expectedUser !== "string" || expectedUser.length === 0) return null;
  const ec = event && event.context;
  const messages = ec && (Array.isArray(ec.contextMessages) ? ec.contextMessages
    : Array.isArray(ec.llmMessages) ? ec.llmMessages
      : Array.isArray(ec.messages) ? ec.messages : null);
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let uIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const t = exactUserMessageText(m);
    if (t === expectedUser) { uIdx = i; break; }
    if (t !== null) return null;
  }
  if (uIdx < 0) return null;
  const fragments = []; let assistantCount = 0;
  for (let i = uIdx + 1; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "assistant") {
      assistantCount += 1;
      const content = m.content;
      if (typeof content === "string") { if (content.trim()) fragments.push(content); continue; }
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) fragments.push(b.text);
      }
    } else if (m.role === "user") {
      if (exactUserMessageText(m) !== null) return null;
    }
  }
  if (assistantCount === 0) return null;
  const answer = joinVisibleFragments(fragments);
  if (!answer) return null;
  return { user: expectedUser, answer };
}
export function validateTurnText(user, answer) {
  if (typeof user !== "string" || user.trim().length === 0 || user.length > LIMITS.user) return { ok: false, reason: "material_user" };
  if (CONTROL_RE.test(user) || MARKER_RE.test(user) || hasSensitive(user) || user.trim().startsWith("/")) return { ok: false, reason: "material_user" };
  if (typeof answer !== "string" || answer.trim().length === 0 || answer.length > LIMITS.answer) return { ok: false, reason: "material_answer" };
  if (CONTROL_RE.test(answer) || MARKER_RE.test(answer) || hasSensitive(answer)) return { ok: false, reason: "material_answer" };
  if (Buffer.byteLength(JSON.stringify({ user, answer }), "utf8") > LIMITS.bytes) return { ok: false, reason: "material_too_long" };
  return { ok: true };
}

// ---------- config / state helpers ----------
function readGuardConfig(root) {
  try {
    const p = path.join(root, ".pi", "goal-guard", "config.json");
    if (fs.statSync(p).size > 1_000_000) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!isPlainObject(raw) || raw.schema !== 1) return null;
    if (typeof raw.root !== "string" || !samePath(raw.root, root)) return null;
    if (typeof raw.epoch !== "string" || !raw.epoch || raw.epoch.length > 256) return null;
    return raw;
  } catch { return null; }
}
function allowHas(allow, sid) {
  if (!isPlainObject(allow) || !Array.isArray(allow.sessions)) return false;
  return allow.sessions.includes("*") || allow.sessions.includes(sid);
}
function stateFile(root, sid) {
  if (!safeSid(sid)) return null;
  return path.join(root, ".pi", "goal-guard", "state", "sessions", `${sid}.json`);
}
function normalizeTask(rawTask, idx) {
  if (!isPlainObject(rawTask)) return null;
  const id = typeof rawTask.id === "string" && TASK_ID_RE.test(rawTask.id) ? rawTask.id : `t${idx + 1}`;
  const goalRaw = isPlainObject(rawTask.goal) ? rawTask.goal : { text: rawTask.goal };
  const text = typeof goalRaw.text === "string" ? goalRaw.text.trim() : "";
  if (!text || text.length > LIMITS.goal) return null;
  const decisions = Array.isArray(rawTask.decisions) ? rawTask.decisions.filter((d) => typeof d === "string").slice(0, LIMITS.decisions) : [];
  const state = TASK_STATES.has(rawTask.state) ? rawTask.state : "active";
  const checks = Array.isArray(rawTask.checks) ? rawTask.checks.filter((c) => typeof c === "string").slice(0, LIMITS.checks) : [];
  const branches = Array.isArray(rawTask.branches) ? rawTask.branches.filter(isPlainObject).slice(0, LIMITS.branches).map((b) => ({
    text: capText(b.text || "", LIMITS.branch), provenance: "user", at: typeof b.at === "string" ? b.at : nowIso(),
  })) : [];
  return {
    id,
    goal: {
      text,
      provenance: "user",
      sourceUser: typeof goalRaw.sourceUser === "string" ? capText(goalRaw.sourceUser, LIMITS.sourceUser) : "",
      establishedAt: typeof goalRaw.establishedAt === "string" ? goalRaw.establishedAt : nowIso(),
    },
    decisions,
    state,
    checks,
    branches,
    revision: isInt(rawTask.revision, 0, Number.MAX_SAFE_INTEGER) ? rawTask.revision : 1,
    createdAt: typeof rawTask.createdAt === "string" ? rawTask.createdAt : nowIso(),
    updatedAt: typeof rawTask.updatedAt === "string" ? rawTask.updatedAt : nowIso(),
  };
}
function normalizeRecord(root, sid, raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.schema !== 1 && raw.schema !== 2) return null;
  if (typeof raw.root !== "string" || !samePath(raw.root, root)) return null;
  if (raw.sessionId !== sid) return null;
  const now = nowIso();
  let tasks = [];
  if (raw.schema === 2) {
    if (!Array.isArray(raw.tasks) || raw.tasks.length > 64) return null;
    const seen = new Set();
    for (let i = 0; i < raw.tasks.length; i++) {
      const t = normalizeTask(raw.tasks[i], i);
      if (!t || seen.has(t.id)) return null;
      seen.add(t.id);
      tasks.push(t);
    }
  } else {
    if (raw.goal && isPlainObject(raw.goal) && typeof raw.goal.text === "string" && raw.goal.text.trim()) {
      const t = normalizeTask({
        id: "t1", goal: raw.goal, decisions: raw.decisions, state: raw.state,
        branches: raw.branches, revision: typeof raw.revision === "number" ? raw.revision : 1,
      }, 0);
      if (t) tasks.push(t);
    }
  }
  return {
    schema: 2,
    root,
    sessionId: sid,
    epoch: typeof raw.epoch === "string" ? raw.epoch : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
    revision: isInt(raw.revision, 0, Number.MAX_SAFE_INTEGER) ? raw.revision : 0,
    tasks,
    counts: normalizeCounts(raw.counts),
    disarmed: raw.disarmed === true,
    lastOutcome: typeof raw.lastOutcome === "string" ? raw.lastOutcome : "",
    lastEvalSeq: isInt(raw.lastEvalSeq, 0, Number.MAX_SAFE_INTEGER) ? raw.lastEvalSeq : 0,
    processedSeq: isInt(raw.processedSeq, 0, Number.MAX_SAFE_INTEGER) ? raw.processedSeq : 0,
    errorStreak: isInt(raw.errorStreak, 0, 999) ? raw.errorStreak : 0,
    lastError: isPlainObject(raw.lastError) ? sanitizeDiagnosticFields({ ...raw.lastError, event: "error" }) : null,
    lastRecovery: typeof raw.lastRecovery === "string" && !Number.isNaN(Date.parse(raw.lastRecovery)) ? raw.lastRecovery : null,
    pendingReminder: normalizePendingReminder(raw.pendingReminder),
  };
}
export function readSharedRecord(root, sid) {
  try {
    const file = stateFile(root, sid);
    if (!file || !fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > LIMITS.stateBytes) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isPlainObject(raw) || typeof raw.checksum !== "string" || !/^[0-9a-f]{64}$/.test(raw.checksum)) return null;
    const copy = { ...raw };
    delete copy.checksum;
    if (checksumOf(copy) !== raw.checksum) return null;
    return normalizeRecord(root, sid, copy);
  } catch { return null; }
}
export function writeSharedRecord(root, sid, record) {
  const file = stateFile(root, sid);
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { ...record };
    delete payload.checksum;
    payload.schema = 2;
    const full = { ...payload, checksum: checksumOf(payload) };
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(full, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// ---------- test transport override ----------
let testTransport = null;
export function __setTransportForTest(t) {
  testTransport = t && typeof t === "object" ? { ...t } : null;
}

// ---------- in-process shared dedupe registry ----------
const REG = Symbol.for("pi.goal-guard.sharedMaintain.v1");
function registry() {
  const g = globalThis;
  if (!(g[REG] instanceof Map)) g[REG] = new Map();
  return g[REG];
}
function turnKey(root, sid, user, answer) {
  return createHash("sha256").update(JSON.stringify([path.resolve(root), sid, user, answer]), "utf8").digest("hex");
}
function cleanup(now) {
  const m = registry();
  for (const [k, e] of m) if (!e.inflight && now - e.at > 60000) m.delete(k);
}
export function cancelSharedTurn(root, sid, user, answer) {
  const e = registry().get(turnKey(root, sid, user, answer));
  if (!e) return false;
  e.cancelled = true;
  try { e.controller.abort(); } catch { /* ignore */ }
  return true;
}

function validateLegacyResult(r, oldTasks) {
  if (!isPlainObject(r)) throw new Error("invalid_maintain_result");
  if (typeof r.action !== "string" || !["keep", "modify", "pause", "withdraw", "branch", "none"].includes(r.action)) {
    throw new Error("invalid_maintain_result");
  }
  if (typeof r.deviated !== "boolean") throw new Error("invalid_maintain_result");
  if (typeof r.goal !== "string" || r.goal.length > LIMITS.goal) throw new Error("invalid_maintain_result");
  if (!Array.isArray(r.decisions) || r.decisions.length > LIMITS.decisions) throw new Error("invalid_maintain_result");
  for (const d of r.decisions) {
    if (typeof d !== "string" || d.trim().length === 0 || d.length > LIMITS.decision) throw new Error("invalid_maintain_result");
    if (CONTROL_RE.test(d) || MARKER_RE.test(d)) throw new Error("invalid_maintain_result");
  }
  if (typeof r.branch !== "string" || r.branch.length > LIMITS.branch) throw new Error("invalid_maintain_result");
  if (CONTROL_RE.test(r.branch) || MARKER_RE.test(r.branch)) throw new Error("invalid_maintain_result");
  const goal = r.goal.trim();
  if (r.action === "none") {
    if (goal !== "" || r.decisions.length !== 0 || r.branch.trim() !== "") throw new Error("invalid_maintain_result");
    return { goal: "", decisions: [], action: "none", branch: "", deviated: r.deviated };
  }
  if (goal.length === 0) throw new Error("invalid_maintain_result");
  if (!validGoalText(goal)) throw new Error("invalid_maintain_result");
  if (r.action === "branch" && r.branch.trim().length === 0) throw new Error("invalid_maintain_result");
  return { goal, decisions: r.decisions.map((d) => d.trim()), action: r.action, branch: r.branch.trim(), deviated: r.deviated };
}

function validateOps(rawOps, tasks) {
  if (!Array.isArray(rawOps) || rawOps.length > 16) throw new Error("invalid_maintain_result");
  const ids = new Set(tasks.map((t) => t.id));
  const seen = new Set();
  const ops = [];
  for (const raw of rawOps) {
    if (!isPlainObject(raw)) throw new Error("invalid_maintain_result");
    if (typeof raw.action !== "string" || !["keep", "modify", "pause", "withdraw", "branch", "complete", "new"].includes(raw.action)) {
      throw new Error("invalid_maintain_result");
    }
    let id = raw.id;
    if (raw.action === "new") {
      if (id !== undefined && id !== null && id !== "") throw new Error("invalid_maintain_result");
      id = undefined;
    } else {
      if (typeof id !== "string" || !ids.has(id)) throw new Error("invalid_maintain_result");
      if (seen.has(id)) throw new Error("invalid_maintain_result");
      seen.add(id);
    }
    let goal = null;
    if (raw.goal !== undefined) {
      if (typeof raw.goal !== "string" || raw.goal.length > LIMITS.goal) throw new Error("invalid_maintain_result");
      const g = raw.goal.trim();
      if (raw.action === "new" || raw.action === "modify") {
        if (!g || !validGoalText(g)) throw new Error("invalid_maintain_result");
      }
      goal = g || null;
    } else if (raw.action === "new" || raw.action === "modify") {
      throw new Error("invalid_maintain_result");
    }
    let decisions = null;
    if (raw.decisions !== undefined) {
      const d = validateDecisions(raw.decisions);
      if (!d) throw new Error("invalid_maintain_result");
      decisions = d;
    }
    let checks = null;
    if (raw.checks !== undefined) {
      const c = validateChecks(raw.checks);
      if (!c) throw new Error("invalid_maintain_result");
      checks = c;
    }
    let branch = null;
    if (raw.branch !== undefined) {
      if (typeof raw.branch !== "string" || raw.branch.length > LIMITS.branch) throw new Error("invalid_maintain_result");
      if (CONTROL_RE.test(raw.branch) || MARKER_RE.test(raw.branch)) throw new Error("invalid_maintain_result");
      branch = raw.branch.trim();
    }
    if (raw.action === "branch" && (!branch || branch.length === 0)) throw new Error("invalid_maintain_result");
    if (raw.deviated !== undefined && typeof raw.deviated !== "boolean") throw new Error("invalid_maintain_result");
    ops.push({ id, action: raw.action, goal, decisions, checks, branch: branch || "", deviated: raw.deviated === true });
  }
  return ops;
}

function cloneTasks(tasks) {
  return tasks.map((t) => ({
    ...t,
    goal: { ...t.goal },
    decisions: t.decisions.slice(),
    checks: t.checks.slice(),
    branches: t.branches.map((b) => ({ ...b })),
  }));
}
function nextTaskId(tasks) {
  let max = 0;
  for (const t of tasks) {
    const m = /^t(\d+)$/.exec(t.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `t${max + 1}`;
}
function applyTaskOp(tasks, op, user, now) {
  const sourceUser = capText(user, LIMITS.sourceUser);
  if (op.action === "new") {
    const id = nextTaskId(tasks);
    tasks.push({
      id,
      goal: { text: op.goal, provenance: "user", sourceUser, establishedAt: now },
      decisions: (op.decisions || []).slice(),
      state: "active",
      checks: (op.checks || []).slice(),
      branches: op.branch ? [{ text: op.branch, provenance: "user", at: now }] : [],
      revision: 1, createdAt: now, updatedAt: now,
    });
    return id;
  }
  const t = tasks.find((x) => x.id === op.id);
  if (!t) throw new Error("invalid_maintain_result");
  if (op.action === "pause") t.state = "paused";
  else if (op.action === "withdraw") t.state = "withdrawn";
  else if (op.action === "complete") t.state = "completed";
  else if (op.action === "keep" || op.action === "modify" || op.action === "branch") {
    if (t.state === "waiting") t.state = "active";
    if (op.goal && op.action !== "keep") {
      t.goal = { text: op.goal, provenance: "user", sourceUser, establishedAt: t.goal.establishedAt || now };
    } else if (op.goal && op.action === "keep") {
      t.goal = { text: op.goal, provenance: "user", sourceUser, establishedAt: t.goal.establishedAt || now };
    }
    if (op.decisions) t.decisions = op.decisions.slice();
    if (op.checks) t.checks = op.checks.slice();
    if (op.action === "branch" && op.branch && t.branches.length < LIMITS.branches) {
      t.branches.push({ text: op.branch, provenance: "user", at: now });
    }
  }
  t.revision += 1;
  t.updatedAt = now;
  return t.id;
}

function applyMaintain(root, cfg, sid, oldRecord, user, result, legacyMode) {
  const now = nowIso();
  const prevTasks = oldRecord ? cloneTasks(oldRecord.tasks) : [];
  const hadTasksBefore = prevTasks.length > 0;
  let tasks = cloneTasks(prevTasks);
  const touchedIds = [];
  const resumedIds = [];
  const deviatedByTask = new Map();
  let outcome = "kept";
  let goalCreated = false;
  let anyDeviated = false;
  if (!legacyMode) {
    for (const op of result.tasks) {
      const beforeIds = new Set(tasks.map((t) => t.id));
      const beforeTask = op.id ? tasks.find((t) => t.id === op.id) : null;
      const wasWaiting = Boolean(beforeTask && beforeTask.state === "waiting");
      const id = applyTaskOp(tasks, op, user, now);
      if (!touchedIds.includes(id)) touchedIds.push(id);
      if (!beforeIds.has(id)) goalCreated = true;
      const afterTask = tasks.find((t) => t.id === id);
      if (wasWaiting && afterTask && afterTask.state === "active"
        && ["keep", "modify", "branch"].includes(op.action) && !resumedIds.includes(id)) resumedIds.push(id);
      if (op.deviated) { deviatedByTask.set(id, true); anyDeviated = true; }
    }
    if (!anyDeviated && result.deviated === true && touchedIds.length) {
      deviatedByTask.set(touchedIds[touchedIds.length - 1], true);
      anyDeviated = true;
    }
    outcome = goalCreated ? "goal_established" : (touchedIds.length ? "updated" : "kept");
    if (tasks.length === 0 && touchedIds.length === 0 && !hadTasksBefore) {
      return { ok: true, action: "none", outcome: "no_task", goalCreated: false, tasks: [], touchedIds: [],
        touchedActiveIds: [], primaryId: null, hadTasksBefore: false, deviated: false, record: oldRecord || null };
    }
  } else {
    const legacy = result;
    if (tasks.length === 0) {
      if (legacy.action === "none" || !legacy.goal.trim()) {
        return { ok: true, action: "none", outcome: "no_task", goalCreated: false, tasks: [], touchedIds: [],
          touchedActiveIds: [], primaryId: null, hadTasksBefore: false, deviated: legacy.deviated, record: oldRecord || null };
      }
      const t = {
        id: "t1",
        goal: { text: legacy.goal, provenance: "user", sourceUser: capText(user, LIMITS.sourceUser), establishedAt: now },
        decisions: legacy.decisions.slice(),
        state: legacy.action === "pause" ? "paused" : legacy.action === "withdraw" ? "withdrawn" : "active",
        checks: [],
        branches: legacy.action === "branch" && legacy.branch ? [{ text: legacy.branch, provenance: "user", at: now }] : [],
        revision: 1, createdAt: now, updatedAt: now,
      };
      tasks.push(t);
      touchedIds.push("t1"); goalCreated = true; outcome = "goal_established";
      if (legacy.deviated) { deviatedByTask.set("t1", true); anyDeviated = true; }
    } else {
      const main = tasks.find((t) => t.state === "active") || tasks[tasks.length - 1];
      const mainWasWaiting = main.state === "waiting";
      if (legacy.action === "keep" || legacy.action === "none") {
        outcome = "kept";
        if (mainWasWaiting) {
          main.state = "active";
          main.revision += 1;
          main.updatedAt = now;
          touchedIds.push(main.id);
          resumedIds.push(main.id);
          outcome = "resumed";
        }
        if (legacy.deviated && main.state === "active") {
          deviatedByTask.set(main.id, true); anyDeviated = true;
          if (!touchedIds.includes(main.id)) touchedIds.push(main.id);
        }
      } else {
        if (legacy.action === "pause") main.state = "paused";
        else if (legacy.action === "withdraw") main.state = "withdrawn";
        else {
          if (main.state === "waiting") main.state = "active";
          if (mainWasWaiting && main.state === "active" && !resumedIds.includes(main.id)) resumedIds.push(main.id);
          if (legacy.goal) main.goal = { text: legacy.goal, provenance: "user", sourceUser: capText(user, LIMITS.sourceUser), establishedAt: main.goal.establishedAt || now };
          main.decisions = legacy.decisions.slice();
          if (legacy.action === "branch" && legacy.branch && main.branches.length < LIMITS.branches) {
            main.branches.push({ text: legacy.branch, provenance: "user", at: now });
          }
        }
        main.revision += 1; main.updatedAt = now;
        touchedIds.push(main.id);
        outcome = legacy.action === "pause" ? "paused" : legacy.action === "withdraw" ? "withdrawn" : legacy.action === "modify" ? "modified" : "branched";
        if (legacy.deviated) { deviatedByTask.set(main.id, true); anyDeviated = true; }
      }
    }
  }
  const rec = oldRecord ? { ...oldRecord } : {
    schema: 2, root, sessionId: sid, epoch: cfg.epoch, updatedAt: now, revision: 0,
    tasks: [], counts: normalizeCounts(null), disarmed: false, lastOutcome: "",
    lastEvalSeq: 0, processedSeq: 0,
  };
  rec.schema = 2; rec.root = root; rec.sessionId = sid; rec.epoch = cfg.epoch; rec.updatedAt = now;
  rec.revision = (rec.revision || 0) + 1;
  rec.tasks = tasks;
  rec.disarmed = false;
  rec.lastEvalSeq = (rec.lastEvalSeq || 0) + 1;
  rec.processedSeq = (rec.processedSeq || 0) + 1;
  const counts = normalizeCounts(oldRecord ? oldRecord.counts : null);
  counts.turns += 1;
  counts.maintains += 1;
  if (anyDeviated) counts.deviated += 1;
  rec.counts = counts;
  rec.lastOutcome = outcome;
  rec.pendingReminder = null;
  if (!writeSharedRecord(root, sid, rec)) throw Object.assign(new Error("state_write_failed"), { code: "state_write_failed" });
  const saved = readSharedRecord(root, sid) || rec;
  const touchedActiveIds = touchedIds.filter((id) => {
    const t = saved.tasks.find((x) => x.id === id);
    return t && t.state === "active";
  });
  const primaryId = touchedActiveIds.length ? touchedActiveIds[touchedActiveIds.length - 1]
    : (saved.tasks.find((t) => t.state === "active") || {}).id || null;
  const primary = primaryId ? saved.tasks.find((t) => t.id === primaryId) : null;
  const deviatedIds = [...deviatedByTask.keys()].filter((id) => deviatedByTask.get(id));
  return {
    ok: true,
    action: legacyMode ? result.action : (goalCreated ? "new" : touchedIds.length ? result.tasks[result.tasks.length - 1].action : "keep"),
    outcome, goalCreated, oldTasks: prevTasks, tasks: saved.tasks, record: saved,
    touchedIds, touchedActiveIds, primaryId, resumedIds,
    hadTasksBefore,
    deviated: anyDeviated, deviatedIds,
    state: primary ? primary.state : "none",
    goal: primary ? primary.goal.text : "",
    decisions: primary ? primary.decisions.slice() : [],
    checks: primary ? primary.checks.slice() : [],
  };
}

function writeDisarmed(root, cfg, sid, oldRecord, reason, err) {
  try {
    const stage = (err && err.detail && typeof err.detail.stage === "string") ? err.detail.stage : "shared_maintain";
    const streak = Math.min(999, ((oldRecord && isInt(oldRecord.errorStreak, 0, 999)) ? oldRecord.errorStreak : 0) + 1);
    const diag = recordError(root, sid, err || Object.assign(new Error(reason), { code: reason }), stage, {
      event: "error", reason: reason || undefined, code: reason || undefined,
      disarmed: true, errorStreak: streak,
      nextAction: streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn",
    });
    const effectiveNext = (!diag.recoverable || diag.auth) ? "manual_check_or_goalguard-retry"
      : (streak >= 3 ? "manual_goalguard_retry_required" : "retry_next_natural_turn");
    diag.nextAction = effectiveNext;
    const rec = oldRecord ? { ...oldRecord } : {
      schema: 2, root, sessionId: sid, epoch: cfg.epoch, updatedAt: nowIso(), revision: 0,
      tasks: [], counts: normalizeCounts(null), disarmed: false, lastOutcome: "", lastEvalSeq: 0, processedSeq: 0,
    };
    rec.root = root; rec.sessionId = sid; rec.epoch = cfg.epoch;
    rec.updatedAt = nowIso(); rec.revision = (rec.revision || 0) + 1;
    rec.disarmed = true;
    const counts = normalizeCounts(rec.counts);
    counts.errors += 1;
    rec.counts = counts;
    rec.lastOutcome = "error_disarmed";
    rec.errorStreak = streak;
    rec.lastError = sanitizeDiagnosticFields({ ...diag, event: "error", disarmed: true, errorStreak: streak, nextAction: effectiveNext });
    rec.lastRecovery = oldRecord && typeof oldRecord.lastRecovery === "string" ? oldRecord.lastRecovery : null;
    rec.pendingReminder = null;
    writeSharedRecord(root, sid, rec);
  } catch { /* ignore */ }
}

export function runSharedMaintain(opts = {}) {
  const { root, sid, user, answer, registry: modelRegistry } = opts;
  if (typeof root !== "string" || !path.isAbsolute(root) || !safeSid(sid)) return Promise.resolve({ ok: false, reason: "invalid_args" });
  const cfgRaw = readGuardConfig(root);
  if (!cfgRaw || typeof cfgRaw.epoch !== "string") return Promise.resolve({ ok: false, reason: "not_allowed" });
  const guardOn = isPlainObject(cfgRaw.guard) && cfgRaw.guard.enabled === true && allowHas(cfgRaw.guard.allow, sid);
  const endOn = isPlainObject(cfgRaw.end) && cfgRaw.end.enabled === true && allowHas(cfgRaw.end.allow, sid);
  if (!guardOn && !endOn) return Promise.resolve({ ok: false, reason: "not_allowed" });
  const cfg = { epoch: cfgRaw.epoch };
  const turnCheck = validateTurnText(user, answer);
  if (!turnCheck.ok) return Promise.resolve({ ok: false, reason: turnCheck.reason });
  const now = Date.now();
  cleanup(now);
  const key = turnKey(root, sid, user, answer);
  const reg = registry();
  const existing = reg.get(key);
  if (existing) {
    if (existing.inflight) return existing.promise;
    if (now - existing.at <= 60000 && existing.epoch === cfg.epoch) return Promise.resolve(existing.result);
    if (existing.epoch !== cfg.epoch) reg.delete(key);
  }
  const oldRecord = readSharedRecord(root, sid);
  let recoveryAttempt = false;
  if (oldRecord && oldRecord.epoch === cfg.epoch && oldRecord.disarmed === true) {
    const le = oldRecord.lastError;
    const recOk = le && le.recoverable === true && oldRecord.errorStreak < 3 && !le.auth;
    if (recOk) {
      recoveryAttempt = true;
      const rec = { ...oldRecord, disarmed: false, revision: (oldRecord.revision || 0) + 1, updatedAt: nowIso(), lastRecovery: nowIso() };
      if (!writeSharedRecord(root, sid, rec)) {
        const r = { ok: false, reason: "disarmed" };
        reg.set(key, { at: now, epoch: cfg.epoch, inflight: false, result: r, cancelled: false });
        return Promise.resolve(r);
      }
      recordDiagnostic(root, sid, { event: "recovery_attempt", stage: le.stage || "shared_maintain", reason: le.reason, code: le.code,
        httpStatus: le.httpStatus, elapsedMs: 0, timeout: le.timeout === true, parseFailure: le.parseFailure === true,
        rejected: le.rejected === true, disarmed: false, errorStreak: oldRecord.errorStreak, recoverable: true,
        nextAction: "retry_once", message: `recovery_attempt:${le.stage || "shared_maintain"}:${le.reason}` });
    } else {
      const r = { ok: false, reason: "disarmed" };
      reg.set(key, { at: now, epoch: cfg.epoch, inflight: false, result: r, cancelled: false });
      return Promise.resolve(r);
    }
  }
  const oldTasks = oldRecord ? oldRecord.tasks : [];
  const main = oldTasks.find((t) => t.state === "active") || null;
  const material = {
    goal: main ? main.goal.text : "",
    decisions: main ? main.decisions.slice() : [],
    user,
    answer,
    tasks: oldTasks.map((t) => ({
      id: t.id, goal: t.goal.text, decisions: t.decisions.slice(), state: t.state, checks: t.checks.slice(),
    })),
  };
  const controller = new AbortController();
  const maintainFn = (testTransport && typeof testTransport.maintain === "function") ? testTransport.maintain
    : (typeof opts.maintain === "function" ? opts.maintain : null);
  const entry = { at: now, epoch: cfg.epoch, inflight: true, cancelled: false, controller, promise: null, result: null };
  entry.promise = (async () => {
    try {
      if (!maintainFn) throw Object.assign(new Error("maintain_unavailable"), { code: "maintain_unavailable" });
      const rawResult = await maintainFn(modelRegistry, material, controller.signal);
      if (entry.cancelled || controller.signal.aborted) return { ok: false, reason: "aborted" };
      const curCfg = readGuardConfig(root);
      if (!curCfg || curCfg.epoch !== cfg.epoch) return { ok: false, reason: "epoch_changed" };
      if (!isPlainObject(rawResult)) throw new Error("invalid_maintain_result");
      let out;
      if (rawResult.tasks !== undefined) {
        if (!Array.isArray(rawResult.tasks)) throw new Error("invalid_maintain_result");
        // Output keeps the legacy 5 keys for compatibility; when tasks[] is
        // present only its types are checked here (ops validity checked below).
        if (typeof rawResult.action !== "string" || !["keep", "modify", "pause", "withdraw", "branch", "none"].includes(rawResult.action)) {
          throw new Error("invalid_maintain_result");
        }
        if (typeof rawResult.deviated !== "boolean") throw new Error("invalid_maintain_result");
        if (typeof rawResult.goal !== "string" || rawResult.goal.length > LIMITS.goal) throw new Error("invalid_maintain_result");
        if (!Array.isArray(rawResult.decisions) || rawResult.decisions.length > LIMITS.decisions) throw new Error("invalid_maintain_result");
        if (typeof rawResult.branch !== "string" || rawResult.branch.length > LIMITS.branch) throw new Error("invalid_maintain_result");
        const ops = validateOps(rawResult.tasks, oldTasks);
        out = applyMaintain(root, cfg, sid, oldRecord, user, { tasks: ops, deviated: rawResult.deviated === true }, false);
      } else {
        const legacy = validateLegacyResult(rawResult, oldTasks);
        if (legacy.action === "none" && oldTasks.length > 0) {
          // Pure chat with existing tasks: do not overwrite; keep all tasks.
          out = applyMaintain(root, cfg, sid, oldRecord, user, { ...legacy, action: "keep", goal: main ? main.goal.text : legacy.goal }, true);
        } else {
          out = applyMaintain(root, cfg, sid, oldRecord, user, legacy, true);
        }
      }
      out.source = "shared";
      try {
        const latest = readSharedRecord(root, sid);
        if (latest && latest.disarmed === true) {
          // Maintain succeeded but full Guard evaluation (screen/review) has
          // not finished yet. Clear only the temporary disarm flag; keep
          // errorStreak/lastError so a later screen/review failure counts as
          // the next consecutive failure. Only Guard finishSharedTurn resets
          // streak and logs recovery_success after the whole turn succeeds.
          latest.disarmed = false;
          latest.updatedAt = nowIso();
          latest.revision = (latest.revision || 0) + 1;
          writeSharedRecord(root, sid, latest);
        }
        if (recoveryAttempt) recordDiagnostic(root, sid, { event: "recovery_maintained", stage: "shared_maintain", reason: "maintain_ok", code: "ok",
          disarmed: false, errorStreak: latest ? (latest.errorStreak || 0) : (oldRecord ? (oldRecord.errorStreak || 0) : 0),
          recoverable: true, nextAction: "evaluate_turn", message: "recovery_maintained" });
      } catch { /* diagnostics best effort */ }
      entry.result = out;
      return out;
    } catch (err) {
      if (entry.cancelled || controller.signal.aborted) return { ok: false, reason: "aborted" };
      const reason = err && err.code ? String(err.code) : (err && err.message === "invalid_maintain_result" ? "invalid_maintain_result" : "maintain_error");
      const curCfg = readGuardConfig(root);
      if (curCfg && curCfg.epoch === cfg.epoch) writeDisarmed(root, cfg, sid, readSharedRecord(root, sid) || oldRecord, reason, err);
      const r = { ok: false, reason, error: true };
      entry.result = r;
      return r;
    } finally {
      entry.inflight = false;
      entry.at = Date.now();
    }
  })();
  reg.set(key, entry);
  return entry.promise;
}

// Set one task state (used by End completion/waiting). Preserves tasks/epoch.
export function markTaskState({ root, sid, epoch, taskId, state }) {
  try {
    if (typeof root !== "string" || !path.isAbsolute(root) || !safeSid(sid)) return { ok: false, reason: "invalid_args" };
    if (!TASK_STATES.has(state)) return { ok: false, reason: "bad_state" };
    const rec = readSharedRecord(root, sid);
    if (!rec) return { ok: false, reason: "no_record" };
    if (typeof epoch === "string" && rec.epoch !== epoch) return { ok: false, reason: "epoch_mismatch" };
    const t = rec.tasks.find((x) => x.id === taskId);
    if (!t) return { ok: false, reason: "no_task" };
    if (state === "completed" && t.state !== "active" && t.state !== "waiting") return { ok: false, reason: "not_active" };
    t.state = state;
    t.revision += 1;
    t.updatedAt = nowIso();
    rec.revision += 1;
    rec.updatedAt = nowIso();
    rec.lastOutcome = state === "completed" ? "completed" : rec.lastOutcome;
    if (rec.pendingReminder && rec.pendingReminder.taskId === taskId) rec.pendingReminder = null;
    if (!writeSharedRecord(root, sid, rec)) return { ok: false, reason: "write_failed" };
    return { ok: true, record: rec, task: t };
  } catch { return { ok: false, reason: "error" }; }
}

// Legacy alias from r2 (goal-text based) — prefer taskId based markTaskState.
export function markSharedGoalCompleted({ root, sid, epoch, goalText, taskId }) {
  const rec = readSharedRecord(root, sid);
  if (!rec) return { ok: false, reason: "no_record" };
  let id = taskId;
  if (!id) {
    const t = rec.tasks.find((x) => x.goal.text === goalText && x.state === "active");
    if (t) id = t.id;
  }
  if (!id) return { ok: false, reason: "no_task" };
  return markTaskState({ root, sid, epoch, taskId: id, state: "completed" });
}

export { LIMITS as SHARED_LIMITS };
