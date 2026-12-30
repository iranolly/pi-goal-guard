// Goal Guard · Pi package extension entry.
// Config-driven per project root (<cwd>/.pi/goal-guard/config.json); state lives under
// <cwd>/.pi/goal-guard/state/sessions/. No config or disabled config = no-op.
import path from "node:path";
import { createGoalGuard, loadConfig, PRODUCT, VERSION } from "./guard.core.mjs";
import {
  screen as screenTransport,
  maintain as maintainTransport,
  incoming as incomingTransport,
  judgeEnd as judgeEndTransport,
  review as reviewTransport,
} from "../shared/review.ts";

const INSTALLED = Symbol.for("pi.goal-guard.v1");

function safeNotify(ctx: any, message: string, level?: string): void {
  try {
    if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
      ctx.ui.notify(String(message), level || "info");
    }
  } catch { /* UI failure never changes product state */ }
}

function rootOf(ctx: any): string | null {
  try {
    const cwd = ctx && typeof ctx.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : "";
    if (cwd) return path.resolve(cwd);
  } catch { /* invalid/stale ctx */ }
  try { return path.resolve(process.cwd()); } catch { return null; }
}

function availabilityText(value: boolean | null | undefined): string {
  if (value === true) return "可用（Pi 中已发现且已配置认证）";
  if (value === false) return "不可用（模型缺失或未配置认证）";
  return "未配置";
}

function formatDoctor(status: any): string {
  const lines: string[] = [];
  lines.push(`Goal Guard ${status.version || ""} 配置检查`);
  lines.push(`- 配置文件: ${status.configValid ? "有效" : `无效${status.configError ? ` (${status.configError})` : ""}`}`);
  lines.push(`- Guard 状态: ${status.enabled ? "已启用" : "未启用"}`);
  const review = status.models && status.models.review;
  const decision = status.models && status.models.decision;
  const availability = status.modelAvailability || {};
  if (review) lines.push(`- 复核/维护模型: ${review.provider}/${review.model} — ${availabilityText(availability.review)}`);
  else lines.push("- 复核/维护模型: 未配置");
  if (decision) lines.push(`- 初筛决策模型: ${decision.provider}/${decision.model} — ${availabilityText(availability.decision)}`);
  else lines.push("- 初筛决策模型: 未配置（改用复核/维护模型做聊天 JSON 初筛）");
  if (status.configValid && status.enabled) {
    lines.push(`- 当前会话: ${status.allowed ? "允许" : "不在 guard.allow.sessions 中"}`);
  }
  if (status.counts && typeof status.counts.errors === "number") {
    lines.push(`- 会话状态: errors=${status.counts.errors}, disarmed=${status.disarmed === true ? "true" : "false"}`);
  }
  lines.push(status.setupHint ? `- 下一步: ${status.setupHint}` : "- 结论: 配置与模型检查通过；无需操作。");
  return lines.join("\n");
}

export default function goalGuard(pi: any): void {
  if (!pi || pi[INSTALLED]) return;
  const engines = new Map<string, any>();

  function selectionFor(root: string, role: "screen" | "review"): any {
    const cfg: any = loadConfig(root);
    if (!cfg || cfg.valid !== true || !cfg.models) {
      const err: any = new Error("model_config_invalid");
      err.code = "model_config_invalid";
      throw err;
    }
    if (role === "screen") {
      if (cfg.models.decision) {
        return { provider: cfg.models.decision.provider, model: cfg.models.decision.model, kind: "classifier" };
      }
      return { provider: cfg.models.review.provider, model: cfg.models.review.model, kind: "chat" };
    }
    if (!cfg.models.review) {
      const err: any = new Error("model_config_invalid");
      err.code = "model_config_invalid";
      throw err;
    }
    return { provider: cfg.models.review.provider, model: cfg.models.review.model, kind: "chat" };
  }

  function engineFor(ctx: any): any {
    const root = rootOf(ctx);
    if (!root) return null;
    const existing = engines.get(root);
    if (existing) return existing;
    let engine: any;
    try {
      engine = createGoalGuard({
        root,
        screen: (registry: any, material: any, signal?: any) =>
          screenTransport(registry, material, signal, selectionFor(root, "screen")),
        review: (registry: any, material: any, signal?: any) =>
          reviewTransport(registry, material, signal, selectionFor(root, "review")),
        maintain: (registry: any, material: any, signal?: any) =>
          maintainTransport(registry, material, signal, selectionFor(root, "review")),
        incoming: (registry: any, material: any, signal?: any) =>
          incomingTransport(registry, material, signal, selectionFor(root, "review")),
        judgeEnd: (registry: any, material: any, signal?: any) =>
          judgeEndTransport(registry, material, signal, selectionFor(root, "review")),
      });
    } catch {
      return null;
    }
    engines.set(root, engine);
    return engine;
  }

  pi[INSTALLED] = { engines };

  pi.registerCommand("goalguard-status", {
    description: "Goal Guard：查看本地状态、配置错误与模型可用性提示（不含用户/答文原文，不外发）",
    handler: async (_args: string, ctx: any) => {
      try {
        const engine = engineFor(ctx);
        if (!engine) throw new Error("unavailable");
        safeNotify(ctx, `GOALGUARD-STATUS ${JSON.stringify(engine.status(ctx))}`, "info");
      } catch {
        safeNotify(ctx, "GOALGUARD-STATUS 不可用", "warning");
      }
    },
  });

  pi.registerCommand("goalguard-doctor", {
    description: "Goal Guard：用可读文本检查配置与模型可用性（不发外部请求）",
    handler: async (_args: string, ctx: any) => {
      try {
        const engine = engineFor(ctx);
        if (!engine) throw new Error("unavailable");
        safeNotify(ctx, formatDoctor(engine.status(ctx)), "info");
      } catch {
        safeNotify(ctx, "GOALGUARD-DOCTOR 不可用", "warning");
      }
    },
  });

  pi.registerCommand("goalguard-retry", {
    description: "Goal Guard：手动清除停用状态并按普通规则重试（保留上次错误）",
    handler: async (_args: string, ctx: any) => {
      try {
        const engine = engineFor(ctx);
        if (!engine) throw new Error("unavailable");
        const res = engine.commandRetry(ctx);
        safeNotify(ctx, res.message, res.ok ? "info" : "warning");
      } catch {
        safeNotify(ctx, "GoalGuard 重试失败（状态未改变）。", "warning");
      }
    },
  });

  pi.registerCommand("goalguard-revoke", {
    description: "Goal Guard：清除当前会话目标记录并停止外发",
    handler: async (_args: string, ctx: any) => {
      try {
        const engine = engineFor(ctx);
        if (!engine) throw new Error("unavailable");
        const res = engine.commandRevoke(ctx);
        safeNotify(ctx, res.message, res.ok ? "info" : "warning");
      } catch {
        safeNotify(ctx, "GoalGuard 操作失败（状态未改变）。", "warning");
      }
    },
  });

  pi.registerCommand("goalguard-authorize", {
    description: "Goal Guard：兼容 /goalguard-authorize off 停止本会话外发（配置管理开关）",
    handler: async (args: string, ctx: any) => {
      try {
        const engine = engineFor(ctx);
        if (!engine) throw new Error("unavailable");
        const res = engine.commandAuthorize(typeof args === "string" ? args : "", ctx);
        safeNotify(ctx, res.message, res.ok ? "info" : "warning");
      } catch {
        safeNotify(ctx, "GoalGuard 操作失败（状态未改变）。", "warning");
      }
    },
  });

  pi.on("session_start", async (_event: any, ctx: any) => {
    try { engineFor(ctx)?.onSessionStart(ctx); } catch { /* no-op */ }
  });
  pi.on("session_shutdown", async (_event: any, ctx: any) => {
    try {
      const engine = engineFor(ctx);
      if (!engine) return;
      try { await engine.flush(ctx); } catch { /* no-op */ }
      try { engine.onSessionShutdown(); } catch { /* no-op */ }
    } catch { /* no-op */ }
  });
  pi.on("input", async (event: any, ctx: any) => {
    try { engineFor(ctx)?.onInput(event, ctx); } catch { /* fail closed: never alter input */ }
    return undefined;
  });
  pi.on("agent_start", async (_event: any, ctx: any) => {
    try { engineFor(ctx)?.onAgentStart(ctx); } catch { /* no-op */ }
  });
  pi.on("tool_call", async (_event: any, ctx: any) => {
    try { engineFor(ctx)?.onToolActivity(ctx); } catch { /* no-op */ }
    return undefined;
  });
  pi.on("tool_execution_start", async (_event: any, ctx: any) => {
    try { engineFor(ctx)?.onToolActivity(ctx); } catch { /* no-op */ }
  });
  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    try { engineFor(ctx)?.onBeforeSettle(event, ctx); } catch { /* fail closed */ }
    return undefined;
  });
  pi.on("context_with_system", async (event: any, ctx: any) => {
    try {
      const engine = engineFor(ctx);
      return engine ? await engine.onContextWithSystem(event, ctx) : undefined;
    } catch { return undefined; }
  });
  pi.on("agent_settled", async (event: any, ctx: any) => {
    try { engineFor(ctx)?.onAgentSettled(event, ctx); } catch { /* no-op */ }
  });
}

export { PRODUCT, VERSION };
