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
