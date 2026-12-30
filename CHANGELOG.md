# Changelog

## 1.2.0 - 2026-12-30

- 新增 `/goalguard-doctor`：用简短可读文本检查配置文件、Guard 开关、`models.review`/`models.decision` 可用性与当前会话白名单，并给出下一步修复建议（不发外部请求、不读取或输出密钥/原文）。
- README 增加同 provider 复用密钥的 classifier 配置示例：在已有 provider 的 `models` 中追加 `type: "classifier"` 条目并通过模型级 `baseUrl` 指向 System One 的 `/v1` 地址，无需复制 `apiKey`。
- README 明确升级注意事项：1.0.x 配置需添加 `models.review`；从旧内部 Guard 迁移时应停用旧扩展，避免重复加载。
- 已用真实 Pi RPC 验证 `/goalguard-doctor` 在配置缺失时的输出；其余配置/模型可用性诊断与既有 `/goalguard-status` 输出在本地安装后复验。

## 1.1.0 - 2026-12-30

- 模型全部改为配置文件驱动：`config.json` 的 `models.review`（启用时必填，Pi 聊天模型）与 `models.decision`（可选，Pi classifier/decision 模型）；省略 `models.decision` 时改用 `models.review` 聊天模型做 JSON 初筛。
- 移除写死的 provider、model 与 endpoint（不再固定 Jev/Flash 路由），不再直接依赖 `@earendil-works/pi-ai`，只通过 Pi 扩展的 `ctx.modelRegistry` 调用用户已配置的模型。
- 初筛支持两条路径：配置了 `models.decision` 时调用 `ctx.modelRegistry.classify()`；否则用 `models.review` 输出 `{"score":0..100}`。
- `/goalguard-status` 与 `status()` 新增 `configError`、`models`、`modelAvailability`、`setupHint`，检查配置错误、模型未配置/未认证及会话白名单，不再静默回退到固定路由。
- 新增 `examples/config.example.json` 和 README 的 Pi 模型配置引导：说明聊天模型与 classifier 模型的准备方式、自定义 `models.json` 条目及可选 fallback。
- 新增模型相关诊断错误码（`review_model_unavailable`、`review_model_auth_missing`、`model_config_invalid`、`config_*` 等），保持不记录原文与凭据。
- 已实测（Windows + Pi 1.12.0 真实 CLI，临时项目已清理）：
  - 配置 `models.review` + `models.decision`（自定义 `models.json` classifier 条目，`type: "classifier"`、`api: "typesafe-system-one"`）两轮真实会话：真实 classifier 初筛与聊天复核均被调用，`screened=1`、`reviews=1`、`errors=0`、`disarmed=false`。
  - 删除 `models.decision` 后两轮真实会话：聊天 JSON 初筛与聊天复核均被调用，`screened=1`、`reviews=1`、`errors=0`、`disarmed=false`。
  - 真实 Pi RPC `/goalguard-status`：缺失 decision provider 时 `modelAvailability.decision=false` 并输出 `setupHint`；缺少 `models.review` 时 `configValid=false`、`configError=config_review_model_missing` 并输出修复提示。
  - 验证覆盖自定义 classifier provider（System One 协议）与无 decision 的聊天初筛两条路径；未逐一验证所有第三方内置 provider 的密钥与 endpoint 差异。

## 1.0.0 - 2026-12-30

- First public Pi package release of Goal Guard.
- Persist pending reminders across session reloads/process restarts.
- Support Pi 1.12 request-local custom messages (e.g. `inject-current-time`) during reminder injection validation.
- Split transport deadlines: Jev screen 30s, Flash maintain/review 60s, incoming precheck 15s.
- Incoming precheck failures no longer disarm the session; schema handling tolerates harmless JSON serialization drift.
- Package entry resolves the project root dynamically from the Pi extension context (`ctx.cwd`).
