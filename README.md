# pi-goal-guard

Goal Guard（`pi-goal-guard`）是一个 Pi 扩展：它按会话维护用户当前的任务目标与已确认决定，独立筛查助手答文是否偏离目标；确认偏离后，在下一个自然用户轮注入一次 `[Goal fact]` 系统提醒。

它是**提醒器，不是硬拦截器**：不阻断回答、不改用户目标；只根据独立复核结果提醒模型回到既定目标。

## 安装

仓库本身就是一个 Pi package。要求 Pi 校验项目已受信。

```bash
# 安装固定版本（推荐）
pi install git:github.com/iranolly/pi-goal-guard@v1.0.0

# 更新
pi update --extensions

# 移除
pi remove git:github.com/iranolly/pi-goal-guard
```

安装后 Pi 会加载 `extensions/goal-guard.ts`。扩展在**配置缺失或未启用时完全 no-op**：不采集、不写 state、不调用模型。

## 配置（默认关闭）

在项目根目录创建 `.pi/goal-guard/config.json`（`root` 必须等于 Pi 会话的项目根绝对路径）：

```json
{
  "schema": 1,
  "root": "F:/path/to/your/project",
  "epoch": "replace-with-any-random-hex-string",
  "guard": {
    "enabled": true,
    "every": 1,
    "threshold": 50,
    "allow": {
      "sessions": ["*"]
    }
  }
}
```

- `guard.enabled`：`false`/无配置 = 关闭。
- `every`：采样初筛频率（1–100）；`1` 表示每个已有任务的自然轮都初筛。
- `threshold`：0–100；初筛分数达到阈值才会调用独立 Flash 复核。
- `allow.sessions`：允许的会话 id 列表；`["*"]` 表示该项目的所有会话。**不确定时请明确列会话 id**，不要随意使用 `*`。
- 修改配置后重新加载会话或重启 Pi 生效。
- 换 `epoch` 会使旧会话记录失效并在下一次加载时重新启用。

`.pi/goal-guard/state/` 与 `.pi/goal-guard/logs/` 包含会话目标摘要和错误诊断。建议在项目 `.gitignore` 中忽略：

```gitignore
.pi/goal-guard/state/
.pi/goal-guard/logs/
```

## 需要的 Provider / 模型

当前版本（1.0.0）的复核传输是**固定路由**，需要你的 Pi `models.json` / 凭据中已配置以下两个 provider 和模型，否则复核会报错并按关闭处理：

| 用途 | Provider id | 模型 id | 要求 |
|---|---|---|---|
| 初筛（Jev） | `ir-apikey-typesafe` | `jev-latest` | `baseUrl` 为 `https://ai.api.tm` 或 `https://ai.api.tm/v1`；请求固定发往 `https://ai.api.tm/v1/systemone` |
| 维护 / 复核（Flash） | `opencode-pool` | `deepseek-v4.1-flash` | `api` 必须为 `openai-responses`；`baseUrl` 为 `http://127.0.0.1:18787/opencode-go/openai/v1`；请求固定发往该地址下的 `/responses` |

本版本不包含可配置的其他模型/供应商；它面向上述本地/已配置路由使用。不要把密钥写进本仓库或 `config.json`，凭据应通过 Pi 的 provider 配置管理。

## 工作方式

1. 每个自然用户轮结束后（`agent_before_settle`），扩展用独立 Flash 维护当前会话的任务目标、决定和状态（多任务）。
2. 对已有任务的轮次，按 `every` 采样：先用 Jev 对“目标/决定/本轮用户原文/助手答文”做 0–100 偏离初筛。
3. 分数达到 `threshold` 才调用一次独立 Flash 复核；确认 `deviated=true` 才武装下一轮提醒。
4. 下一个自然用户轮到模型请求前，先用 Flash 预检这条新消息是否修改/暂停/撤回/分支当前目标；保持则把 `[Goal fact]` 作为临时 system 消息注入本轮请求，只出现一次。
5. 提醒只存在当前轮请求中，不写入对话历史原文；目标记录按会话持久化在 `.pi/goal-guard/state/sessions/<sessionId>.json`。

扩展支持多个任务：模型可以维护未完成任务、暂停/撤回/完成指定任务；未提及的任务保持不变。预检或复核失败不会阻塞回答；会话被连续失败停用后可用 `/goalguard-retry` 手动恢复，或换 `epoch` 重新启用。

## 命令

在允许的会话中可以使用：

- `/goalguard-status`：查看本会话 Guard 本地状态（目标、任务状态、计数、错误摘要；不外发）。
- `/goalguard-retry`：清除停用状态，下一轮重新尝试。
- `/goalguard-revoke`：清除本会话目标记录并停止该会话外发。
- `/goalguard-authorize off`：仅停止本会话外发（保留目标记录和配置）。

## 隐私与安全边界

- 未配置、未启用、或会话不在 `allow.sessions` 中时，扩展不采集、不写 state、不调用模型、不注入。
- 启用后，扩展会把以下字段发送给上述 Jev/Flash 路由：当前目标、已确认决定、当前用户消息、助手对外可见答文（以及任务元数据/证据字符串）。**不会发送工具调用原文、完整系统提示词或内部思考块**；但用户消息与助手答文本身可能包含敏感内容，请在允许的会话中启用。
- state 只保存目标/决定/任务状态/计数、分支和截断的用户来源摘要（最多 200 字符），不保存完整对话、答文或工具输出。诊断日志只保存错误元数据（阶段、原因码、HTTP 状态、耗时等），不保存原始文本。
- 复核端点只接受固定 URL，禁止重定向，不重试；输出中的 `[Goal fact]` 标记或常见凭据形式会被拒绝。
- Guard 不替代权限控制：可访问本机文件/凭据的其他扩展不受本插件约束。

## 已验证范围与限制

- 已在 Windows + Pi 1.12.0 的真实 CLI 会话中验证扩展加载、真实 Flash maintain、真实 Jev 初筛 + Flash 复核触发偏离提醒，以及进程重启后恢复 pending 并在下一轮成功注入提醒。
- 未验证旧版 Pi（1.10 及更早）、非 Windows 平台、除上述两个固定路由外的模型语义，以及防 prompt injection 的绝对保证；独立复核仍可能误报/漏报。
- 提醒是一次性 system 事实，不保证模型一定改正；是否采信由模型自行判断。
- 1.0.0 只包含 Guard 扩展，不包含其他历史组件。
- 公共 API/配置文件 schema 可能在后续 1.x 版本中演进；跨版本升级请先备份 `.pi/goal-guard/state/` 与 `.pi/goal-guard/config.json`。

## License

MIT. See [LICENSE](LICENSE).
