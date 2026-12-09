# ccr-model-bridge

让本地 **Claude Code** 通过一个 CCR 网关（`127.0.0.1:3456`）同时使用 **WorkBuddy 订阅**和 **NVIDIA 自动模型组**，用 `/model` 临时切换。

- `SKILL.md` — 可移植 skill：给 Windows/macOS/Linux 上的 DSH 或 Claude Code agent 读，按步骤自动部署。
- `nvidia-bridge/` — 已改为跨平台的 NVIDIA NIM 桥（自动故障转移 + 续写），提供 OpenAI 兼容 `/v1/chat/completions`。

> 凭据（WorkBuddy token、NVIDIA key、CCR key）不要提交，需在目标机器用 OAuth 面板 / 环境变量重新获取。

## 让 AI 帮你部署

在 **Windows 或 macOS 的任意一台电脑**上，把这句话发给那边的 AI（DSH 或 Claude Code 都可以）：

```
帮我部署 https://github.com/windxxf/ccr-model-bridge，按 SKILL.md 把 WorkBuddy 和 NVIDIA 自动模型组接到 CCR
```

AI 会 clone 本仓库、读 `SKILL.md`、装依赖、起两个服务并配置 CCR。跨平台通用——`nvidia-bridge` 已用 `os.homedir()` 取代硬编码路径，Windows 走 `%USERPROFILE%\.dsh\`，macOS 走 `~/.dsh/`。

只有两步必须人工做（AI 无法代劳）：
1. 在 `http://127.0.0.1:3088/codebuddyFE` 用浏览器完成 CodeBuddy OAuth 登录（token 与设备绑定、约 28 天过期，不能跨机器拷贝）。
2. 在该机器填 `NVIDIA_API_KEY`（环境变量或 `~/.dsh/.credentials.yaml` / `%USERPROFILE%\.dsh\.credentials.yaml`）。

完成后在 Claude Code 里用 `/model workbuddy/hy4flash-free` 和 `/model nvidia-group/__auto__` 切换。
