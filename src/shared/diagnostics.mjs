// Goal Guard local structured diagnostics (bounded JSONL per session; no network).
// Never logs user/assistant text, prompts, materials, headers, credentials or
// raw responses. Only narrow error codes/stages/counters/templates are stored.
import fs from "node:fs";
import path from "node:path";

export const DIAG_LIMITS = Object.freeze({ maxBytes: 96 * 1024, keepFiles: 3, maxSessions: 48, message: 240, code: 64, field: 80 });
const SAFE_SID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const KNOWN_CODES = new Set([
  "invalid_maintain_result", "maintain_response_invalid", "maintain_material_invalid", "maintain_error",
  "maintain_unavailable", "review_http_status", "review_response_invalid", "review_transport_failed",
  "review_payload_invalid", "review_aborted", "review_second_request", "review_target_url",
  "review_protocol_error", "review_redirect_blocked", "review_response_model", "review_timeout",
  "review_material_invalid", "review_invalid_json", "judge_response_invalid", "judge_material_invalid",
  "judge_unavailable", "judge_error", "incoming_material_invalid", "incoming_response_invalid",
  "invalid_screen_score", "invalid_maintain_checks", "invalid_checks", "error_disarmed", "disarmed",
  "aborted", "timeout", "transport_error", "network_error", "parse_error", "schema_error", "auth_error",
  "review_model_unavailable", "review_model_invalid", "review_model_auth_missing", "review_model_selection_invalid",
  "model_config_invalid", "config_missing", "config_unreadable", "config_json_invalid", "config_schema_invalid",
  "config_root_invalid", "config_root_mismatch", "config_epoch_invalid", "config_guard_invalid",
  "config_models_invalid", "config_review_model_invalid", "config_review_model_missing",
  "config_decision_model_invalid", "config_every_invalid", "config_threshold_invalid", "config_allow_invalid",
  "config_invalid", "not_allowed", "unrecoverable", "unrecognized_error",
]);
const RECOVERABLE_CODES = new Set([
  "invalid_maintain_result", "maintain_response_invalid", "maintain_material_invalid", "maintain_unavailable",
  "maintain_error", "review_http_status", "review_response_invalid", "review_transport_failed",
  "review_payload_invalid", "review_aborted", "review_protocol_error", "review_timeout",
  "review_invalid_json", "judge_response_invalid", "judge_material_invalid", "judge_unavailable",
  "judge_error", "incoming_material_invalid", "incoming_response_invalid", "invalid_screen_score",
  "invalid_checks", "timeout", "transport_error", "network_error", "parse_error", "schema_error",
  "review_model_unavailable", "review_model_auth_missing",
]);
const AUTH_CODES = new Set(["auth_error", "unauthorized", "forbidden", "401", "403"]);
const UNRECOVERABLE_CODES = new Set(["config_invalid", "not_allowed", "unrecoverable", "auth_error"]);

export function isSafeSid(sid) { return typeof sid === "string" && SAFE_SID_RE.test(sid) && !sid.includes(".."); }
export function logDir(root) { return path.join(root, ".pi", "goal-guard", "logs", "diagnostics"); }
export function logPath(root, sid) { return isSafeSid(sid) ? path.join(logDir(root), `${sid}.jsonl`) : null; }

export function sanitizeErrorCode(value) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  const s = value.trim();
  if (!s || s.length > DIAG_LIMITS.code) return "";
  if (/[\r\n\t\0<>"'`\\{}]/.test(s)) return "";
  // Must be a narrow identifier / status token, never prose (no spaces, URLs).
  if (!SAFE_TOKEN_RE.test(s)) return "";
  return s;
}
function safeReason(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s || s.length > 80 || !SAFE_REASON_RE.test(s)) return "unknown_error";
  return s;
}
function safeHttpStatus(v) {
  const n = typeof v === "number" ? v : (typeof v === "string" && /^\d{3}$/.test(v) ? Number(v) : NaN);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}
function safeMs(v) {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
  return n !== null && n >= 0 && n <= 3_600_000 ? n : null;
}
function safeEvent(v) {
  const s = typeof v === "string" && /^[a-z][a-z0-9_.-]{0,39}$/i.test(v) ? v : "diagnostic";
  return s;
}
function safeStage(v) {
  const s = typeof v === "string" && /^[a-z][a-z0-9_.-]{0,39}$/i.test(v) ? v : "unknown";
  return s;
}
function pickRawCode(err) {
  if (!err || typeof err !== "object") return "";
  const cands = [err.code, err.detail?.code, err.reason, err.detail?.reason, err.errorCode];
  for (const c of cands) {
    const s = sanitizeErrorCode(c);
    if (s) return s;
  }
  return "";
}
function extractAuth(err, httpStatus, code) {
  if (httpStatus === 401 || httpStatus === 403) return httpStatus === 401 ? "401" : "403";
  const c = String(code || "").toLowerCase();
  const n = String((err && (err.name || err.code)) || "").toLowerCase();
  if (c.startsWith("401") || n.includes("unauthorized")) return "401";
  if (c.startsWith("403") || n.includes("forbidden")) return "403";
  return null;
}
function isTimeout(err, detail, code) {
  if (detail && detail.timeout === true) return true;
  const c = `${code || ""} ${String((err && err.code) || "")} ${String((err && err.name) || "")}`.toLowerCase();
  return c.includes("timeout") || c.includes("etimedout") || c.includes("abort");
}
function isParseFailure(err, detail, code, httpStatus) {
  if (detail && detail.parseFailure === true) return true;
  const c = String(code || "").toLowerCase();
  return c.includes("parse") || c.includes("response_invalid") || c.includes("invalid_json") || (err instanceof SyntaxError)
    || ((httpStatus === 200) && c.includes("schema"));
}
export function isRecoverableReason(reason, code, httpStatus, auth) {
  if (auth || UNRECOVERABLE_CODES.has(reason) || UNRECOVERABLE_CODES.has(code)) return false;
  const st = safeHttpStatus(httpStatus);
  if (st === 401 || st === 403) return false;
  if (RECOVERABLE_CODES.has(reason) || RECOVERABLE_CODES.has(code)) return true;
  if (st !== null && (st === 408 || st === 429 || (st >= 500 && st <= 599))) return true;
  if (reason === "auth_error" || code === "auth_error") return false;
  return false;
}
const KNOWN_REASONS = new Set([...KNOWN_CODES, "invalid_checks", "error_disarmed"]);

export function normalizeError(err, stage = "unknown", meta = {}) {
  const m = meta && typeof meta === "object" ? meta : {};
  const d = (err && typeof err === "object" && err.detail && typeof err.detail === "object") ? err.detail : {};
  const rawCode = sanitizeErrorCode(m.code) || sanitizeErrorCode(m.reason) || pickRawCode(err) || sanitizeErrorCode(d.code);
  const code = rawCode || "unrecognized_error";
  let reason = safeReason(m.reason || d.reason || err?.reason || code);
  if (!KNOWN_REASONS.has(reason) && KNOWN_REASONS.has(code)) reason = code;
  const httpStatus = safeHttpStatus(d.httpStatus ?? d.status ?? m.httpStatus ?? err?.httpStatus ?? err?.statusCode ?? err?.status);
  const elapsedMs = safeMs(d.elapsedMs ?? m.elapsedMs ?? err?.elapsedMs);
  const timeout = Boolean(d.timeout) || isTimeout(err, d, code);
  const parseFailure = isParseFailure(err, d, code, httpStatus);
  const rejected = Boolean(d.rejected) || Boolean(m.rejected) || (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300));
  const auth = extractAuth(err, httpStatus, code);
  if (auth && (code === "review_http_status" || reason === "review_http_status" || httpStatus === 401 || httpStatus === 403)) {
    reason = auth === "401" ? "review_http_status" : "review_http_status";
  }
  const recoverable = m.recoverable === false ? false : isRecoverableReason(reason, code, httpStatus, auth);
  const stageSafe = safeStage(stage || d.stage || m.stage);
  const parts = [`${stageSafe}:${reason}`];
  if (httpStatus !== null) parts.push(`HTTP ${httpStatus}`);
  if (timeout) parts.push("timeout");
  if (parseFailure) parts.push("parse");
  if (rejected) parts.push("rejected");
  const message = parts.join(" ").slice(0, DIAG_LIMITS.message);
  const requestedNext = typeof m.nextAction === "string" && m.nextAction ? m.nextAction.slice(0, 120) : "";
  const nextAction = (!recoverable || auth)
    ? "manual_check_or_goalguard-retry"
    : (requestedNext || "retry_next_natural_turn");
  return {
    ts: new Date().toISOString(), stage: stageSafe, reason, code, httpStatus, elapsedMs,
    timeout, parseFailure, rejected, auth, recoverable,
    disarmed: m.disarmed === true, errorStreak: Number.isInteger(m.errorStreak) ? m.errorStreak : 0,
    nextAction,
    message,
  };
}

function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
}
function appendSingleLineOk(obj) {
  return typeof obj === "object" && obj !== null && JSON.stringify(obj).length <= 4096;
}
function appendLine(file, line) {
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(fd, line + "\n");
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}
function rotateIfNeeded(file, lineBytes) {
  try {
    const st = fs.statSync(file);
    if (st.size + lineBytes <= DIAG_LIMITS.maxBytes) return;
    const archived = `${file}.1`;
    const archived2 = `${file}.2`;
    try { fs.rmSync(archived2, { force: true }); } catch { /* ignore */ }
    try { if (fs.existsSync(archived)) fs.renameSync(archived, archived2); } catch { /* ignore */ }
    try { fs.renameSync(file, archived); } catch { /* ignore */ }
  } catch { /* file absent or races: just append */ }
}
function pruneOldLogs(dir, keepSid) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl") || /\.jsonl\.[12]$/.test(n));
    if (names.length <= DIAG_LIMITS.maxSessions * DIAG_LIMITS.keepFiles) return;
    const keep = new Set();
    const cur = `${keepSid}.jsonl`;
    for (const n of [cur, `${cur}.1`, `${cur}.2`]) keep.add(n);
    const rest = names.filter((n) => !keep.has(n)).map((n) => {
      try { return { n, t: fs.statSync(path.join(dir, n)).mtimeMs }; } catch { return { n, t: 0 }; }
    }).sort((a, b) => a.t - b.t);
    let remove = names.length - keep.size - (DIAG_LIMITS.maxSessions * DIAG_LIMITS.keepFiles - keep.size);
    for (const x of rest) {
      if (remove <= 0) break;
      try { fs.rmSync(path.join(dir, x.n), { force: true }); remove -= 1; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export function sanitizeDiagnosticFields(info = {}) {
  const src = info && typeof info === "object" ? info : {};
  const out = {
    ts: typeof src.ts === "string" && !Number.isNaN(Date.parse(src.ts)) ? new Date(src.ts).toISOString() : new Date().toISOString(),
    event: safeEvent(src.event || "diagnostic"),
    stage: safeStage(src.stage),
    reason: safeReason(src.reason || src.code || "unknown_error"),
    code: sanitizeErrorCode(src.code) || "unrecognized_error",
    httpStatus: safeHttpStatus(src.httpStatus),
    elapsedMs: safeMs(src.elapsedMs),
    timeout: src.timeout === true,
    parseFailure: src.parseFailure === true,
    rejected: src.rejected === true,
    disarmed: src.disarmed === true,
    errorStreak: Number.isInteger(src.errorStreak) && src.errorStreak >= 0 ? Math.min(src.errorStreak, 999) : 0,
    recoverable: src.recoverable === true,
    auth: sanitizeErrorCode(src.auth) || null,
    nextAction: typeof src.nextAction === "string" && src.nextAction.trim() ? src.nextAction.trim().replace(/[^\x20-\x7e\u4e00-\u9fff]/g, "").slice(0, 120) : "none",
    message: typeof src.message === "string" && src.message.trim() ? src.message.trim().replace(/[\r\n]/g, " ").slice(0, DIAG_LIMITS.message) : "diagnostic",
  };
  return out;
}

export function recordDiagnostic(root, sid, info) {
  try {
    if (typeof root !== "string" || !root || !isSafeSid(sid)) return { ok: false, reason: "invalid_args" };
    const dir = logDir(root);
    mkdirPrivate(dir);
    const file = logPath(root, sid);
    if (!file) return { ok: false, reason: "invalid_sid" };
    const entry = { sid, ...sanitizeDiagnosticFields(info) };
    const line = JSON.stringify(entry);
    if (!appendSingleLineOk(entry) || line.length > 4000) return { ok: false, reason: "entry_too_large" };
    const bytes = Buffer.byteLength(line + "\n", "utf8");
    rotateIfNeeded(file, bytes);
    appendLine(file, line);
    pruneOldLogs(dir, sid);
    return { ok: true, path: file, entry };
  } catch { return { ok: false, reason: "log_failed" }; }
}

export function recordError(root, sid, err, stage, meta = {}) {
  try {
    const norm = normalizeError(err, stage || (err && err.detail && err.detail.stage) || "unknown", meta);
    const entry = { ...norm, event: meta.event || "error" };
    const rec = recordDiagnostic(root, sid, entry);
    return { ...norm, logged: rec.ok === true, path: rec.path || null };
  } catch { return { ts: new Date().toISOString(), stage: safeStage(stage), reason: "unrecognized_error", code: "unrecognized_error", message: "diagnostic_error", logged: false, recoverable: false }; }
}

function readTailLines(file, maxLines = 200) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return [];
    const start = Math.max(0, st.size - Math.min(st.size, DIAG_LIMITS.maxBytes + 4096));
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8").split(/\r?\n/).filter(Boolean).slice(-maxLines);
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  } catch { return []; }
}
export function readSessionDiagnostics(root, sid, limit = 20) {
  try {
    if (!isSafeSid(sid)) return [];
    const file = logPath(root, sid);
    if (!file || !fs.existsSync(file)) return [];
    const lines = readTailLines(file, 300);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === "object") out.push(sanitizeDiagnosticFields(obj));
      } catch { /* skip corrupt line */ }
    }
    return out.reverse();
  } catch { return []; }
}
export function readLastError(root, sid) {
  try {
    const items = readSessionDiagnostics(root, sid, 100);
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const x = items[i];
      if (x.event === "error") return x;
    }
    return null;
  } catch { return null; }
}
export { SAFE_SID_RE as DIAG_SAFE_SID_RE };
