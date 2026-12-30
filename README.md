# pi-goal-guard

Goal Guard（`pi-goal-guard`）是一个 Pi 扩展：按会话维护当前任务目标与已确认决定，独立筛查助手答文是否偏离目标；确认偏离后，在下一个自然用户轮注入一次 `[Goal fact]` 临时提醒。

它是**提醒器，不是硬拦截器**：不阻断回答、不改用户目标、不会替用户做决定。

## 安装

仓库本身就是一个 Pi package。要求 Pi 已信任当前项目。

```bash
# 安装固定版本（推荐）
pi install git:github.com/iranolly/pi-goal-guard@v1.1.0

# 更新
pi update --extensions

# 移除
pi remove git:github.com/iranolly/pi-goal-guard
```

安装后 Pi 加载 `extensions/goal-guard.ts`。配置缺失或未启用时扩展完全 no-op：不采集、不写 state、不调用模型。

## 配置（单个配置文件）

在项目根目录创建 `.pi/goal-guard/config.json`；`root` 必须等于 Pi 会话的项目根绝对路径。可直接复制 [`examples/config.example.json`](examples/config.example.json)：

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
  },
  "models": {
    "review": {
      "provider": "your-chat-provider",
      "model": "your-chat-model"
    },
    "decision": {
      "provider": "your-classifier-provider",
      "model": "your-classifier-model"
    }
  }
}
```

字段说明：

- `guard.enabled`：`false` 或无配置 = 关闭。
- `guard.every`：采样初筛频率（1–100）；`1` 表示每个已有任务的自然轮都初筛。
- `guard.threshold`：0–100；初筛分数达到阈值后才调用独立复核。
- `guard.allow.sessions`：允许的会话 id 列表；`["*"]` 表示该项目所有会话。**不确定时请明确列会话 id**。
- `models.review`：**启用时必填**。一个 Pi 已配置的聊天模型（`provider` 和 `model` 为 Pi 中的 id），用于维护目标、独立复核、新消息预检和结束判断。改这里就是改所有复核/维护模型。
- `models.decision`：可选。一个 Pi 的 classifier/decision 模型，用于 0–100 偏离初筛；**省略时改用 `models.review` 聊天模型做 JSON 初筛**。
- 修改配置后重新加载会话或重启 Pi 生效；换 `epoch` 会使旧会话记录失效并在下一次加载时重新启用。

本插件**不保存密钥、不写死 provider 或 endpoint**，只读取这个配置文件，然后调用 Pi 中已配置的对应模型。`provider`/`model` 必须与 Pi 里的 id 一致，不是 URL；密钥由 Pi 的 `/login`、`models.json` 或环境变量管理，**不要写进 `config.json` 或本仓库**。

### 怎么准备 `models.review`

任选一个 Pi 已可用的聊天模型即可（能通过 `/model` 选用，或在 `models.json`/自定义 provider 中配置并完成认证）。把它的 provider id 和 model id 填到 `models.review`。例如：

```json
"models": {
  "review": { "provider": "my-chat-provider", "model": "my-chat-model" }
}
```

### 怎么准备 `models.decision`

Pi 的“decision models”（模型类型 `classifier`）不用于聊天，也不出现在 `/model` 列表；它们通过 Pi 的 `classify` API 调用。可用的内置 provider/模型可查 Pi 文档 `docs/models.md` 的 “Use decision models” 一节（例如 `typesafe` / `jev-latest` 需要 `TYPESAFE_API_KEY`）。

- **使用 Pi 内置分类模型**：给对应 provider 配置认证（例如设置 `TYPESAFE_API_KEY` 环境变量；其他 provider 用 `/login` 或对应密钥环境变量），然后在配置里写它的 `provider`/`model`：
  ```json
  "models": {
    "review":  { "provider": "my-chat-provider", "model": "my-chat-model" },
    "decision": { "provider": "typesafe", "model": "jev-latest" }
  }
  ```
- **使用自定义分类模型**：在 Pi 的 `models.json` 中声明 `type: "classifier"` 条目及自己的 `api`（provider 级 `api` 只作用于聊天模型），例如：
  ```json
  {
    "providers": {
      "my-classifier": {
        "baseUrl": "https://your-endpoint/v1",
        "apiKey": "$MY_CLASSIFIER_API_KEY",
        "models": [
          { "type": "classifier", "id": "my-classifier-model", "api": "typesafe-system-one", "contextWindow": 32768 }
        ]
      }
    }
  }
  ```
  然后在 `models.decision` 填 `provider: "my-classifier"`、`model: "my-classifier-model"`。`contextWindow` 是 Pi `models.json` 的必填字段；System One 协议会在 `baseUrl` 后追加 `systemone`，所以代理 endpoint 通常把 `baseUrl` 写到 `/v1`（例如 `https://your-endpoint.example/v1` → `https://your-endpoint.example/v1/systemone`）。
- **复用已有 provider 的密钥**：如果分类模型和聊天模型走同一个网关/密钥（只是路径不同），可直接在已有 provider 的 `models` 里追加一个同 `id`、`type: "classifier"` 的条目，并用模型级 `baseUrl` 指向 System One 的 `/v1` 地址；不需要复制 `apiKey`，也不影响聊天模型：
  ```json
  {
    "providers": {
      "my-provider": {
        "baseUrl": "https://your-endpoint.example",
        "api": "openai-responses",
        "apiKey": "$MY_API_KEY",
        "models": [
          { "id": "my-chat-model" },
          {
            "type": "classifier",
            "id": "my-classifier-model",
            "api": "typesafe-system-one",
            "baseUrl": "https://your-endpoint.example/v1",
            "contextWindow": 32768
          }
        ]
      }
    }
  }
  ```
  如果内置 `typesafe` 的密钥与你实际使用的代理 endpoint 不匹配，请像上面这样声明自己的 classifier 条目/ provider。
- **不想配分类模型**：删除 `models.decision`。扩展会改用 `models.review` 聊天模型输出 0–100 的 JSON 分数；少一个模型依赖，但初筛走聊天补全而非原生分类 API。

### 检查配置是否可用

先运行 `/goalguard-doctor` 查看可读检查结果；需要机器可读细节时运行 `/goalguard-status`。两者都只读本地配置，不发外部请求。

- `/goalguard-doctor` 用简短文本列出：配置文件是否有效、Guard 是否启用、`review`/`decision` 模型是否已在 Pi 中找到且配置认证、当前会话是否在允许列表、以及下一步修复建议。
- `/goalguard-status` 返回完整 JSON，包含：

- `configValid` / `configError`：配置文件是否存在、JSON 是否有效、必填字段是否齐全（如 `config_review_model_missing`、`config_root_mismatch`）。
- `models`：当前读取到的 `review` / `decision` 选择。
- `modelAvailability`：`review` 和 `decision` 在 Pi 模型注册表中是否存在且已配置认证（`true`/`false`/`null`）。这是本地同步检查，不发网络请求，不校验远端密钥是否真的有效；密钥/endpoint 错误会在实际调用时以模型错误码出现。
- `setupHint`：针对配置错误、模型不可用或会话不在 `allow.sessions` 的具体修复提示。

把 `setupHint` 当诊断入口：配置缺失/错误时不会采集或调用模型；模型不可用时不会发送请求。

`.pi/goal-guard/state/` 与 `.pi/goal-guard/logs/` 包含会话目标摘要和错误诊断。建议在项目 `.gitignore` 中忽略：

```gitignore
.pi/goal-guard/state/
.pi/goal-guard/logs/
```

## 工作方式

1. 每个自然用户轮结束后（`agent_before_settle`），扩展用 `models.review` 维护当前会话的任务目标、决定和状态（支持多任务）。
2. 对已有任务的轮次，按 `every` 采样：
   - 配置了 `models.decision` 时，用该 classifier 对“目标/决定/本轮用户原文/助手答文”做原生 0–100 偏离初筛；
   - 未配置时，用 `models.review` 聊天模型输出 `{"score": 0..100}` 做初筛。
3. 分数达到 `threshold` 才用 `models.review` 做一次独立偏离复核；确认 `deviated=true` 才武装下一轮提醒。
4. 下一个自然用户轮到模型请求前，先用 `models.review` 预检这条新消息是否修改/暂停/撤回/分支当前目标；保持则把 `[Goal fact]` 作为临时 system 消息注入本轮请求，只出现一次。
5. 提醒只存在当前轮请求中，不写入对话历史原文；目标记录按会话持久化在 `.pi/goal-guard/state/sessions/<sessionId>.json`。

未提及的任务保持不变。预检或复核失败不会阻塞回答；会话被连续失败停用后可用 `/goalguard-retry` 手动恢复，或换 `epoch` 重新启用。模型超时：分类初筛 30s、聊天调用 60s、新消息预检 15s；每次调用单次且不自动重试。

## 命令

在允许的会话中可以使用：

- `/goalguard-doctor`：可读文本检查配置、模型可用性和下一步修复建议（不发外部请求）。
- `/goalguard-status`：查看本会话 Guard 本地状态 JSON、配置错误、模型可用性和修复提示（不含用户/答文原文，不外发）。
- `/goalguard-retry`：清除停用状态，下一轮重新尝试。
- `/goalguard-revoke`：清除本会话目标记录并停止该会话外发。
- `/goalguard-authorize off`：仅停止本会话外发（保留目标记录和配置）。

## 隐私与安全边界

- 未配置、未启用、或会话不在 `allow.sessions` 中时，扩展不采集、不写 state、不调用模型、不注入。
- 启用后，扩展会把以下字段发送给**你在 `config.json` 里选择的模型 provider**：当前目标、已确认决定、当前用户消息、助手对外可见答文（以及任务元数据/证据字符串）。**不会发送工具调用原文、完整系统提示词或内部思考块**；但用户消息与助手答文本身可能包含敏感内容，请在允许的会话中启用并只选择你信任的模型 provider。
- state 只保存目标/决定/任务状态/计数、分支和截断的用户来源摘要（最多 200 字符），不保存完整对话、答文或工具输出。诊断日志只保存错误元数据（阶段、原因码、耗时等），不保存原始文本。
- 初筛/复核/维护输出中的 `[Goal fact]` 标记或常见凭据形式会被拒绝；模型调用单次、客户端不自动重试。网络请求由 Pi 的对应模型 provider 实现处理，其重定向/代理行为取决于该 provider 配置。
- Guard 不替代权限控制：可访问本机文件/凭据的其他扩展不受本插件约束。

## 已验证范围与限制

- 已在 Windows + Pi 1.12.0 真实 CLI 会话中验证配置文件驱动的模型选择、扩展加载与模型可用性诊断；具体验证范围见 CHANGELOG。
- 未验证旧版 Pi（1.10 及更早）、非 Windows 平台，以及所有第三方 provider 的兼容性；自定义 classifier 需 Pi 支持对应 `api` 协议。
- 独立复核仍可能误报/漏报；提醒是一次性 system 事实，不保证模型一定改正。防 prompt injection 不是绝对保证。
- 1.x 只包含 Guard 扩展，不包含其他历史组件。公共 API/配置文件 schema 可能在后续 1.x 版本中演进；跨版本升级请先备份 `.pi/goal-guard/state/` 与 `.pi/goal-guard/config.json`。
- 从 1.0.x 升级到 1.1+ 时，旧配置没有 `models` 块；请在 `config.json` 中添加 `models.review`（否则会报 `config_review_model_missing` 并保持 no-op）。从旧内部 Guard 迁移时，把旧配置改成新的 `.pi/goal-guard/config.json` 并停用旧扩展，避免两个 Guard 同时加载。

## License

MIT. See [LICENSE](LICENSE).
