# ccr-model-bridge

让本地 **Claude Code** 通过一个 CCR 网关（`127.0.0.1:3456`）同时使用 **WorkBuddy 订阅**和 **NVIDIA 自动模型组**，用 `/model` 临时切换。

- `SKILL.md` — 可移植 skill：给 Windows/macOS/Linux 上的 DSH 或 Claude Code agent 读，按步骤自动部署。
- `nvidia-bridge/` — 已改为跨平台的 NVIDIA NIM 桥（自动故障转移 + 续写），提供 OpenAI 兼容 `/v1/chat/completions`。

> 凭据（WorkBuddy token、NVIDIA key、CCR key）不要提交，需在目标机器用 OAuth 面板 / 环境变量重新获取。

Windows 电脑上让 AI 执行：把本仓库地址发给它，说「帮我部署 https://github.com/windxxf/ccr-model-bridge」。
