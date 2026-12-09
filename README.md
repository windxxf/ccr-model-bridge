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

> 手动两步 quick-ref:
> 1. 在 `http://127.0.0.1:3088/codebuddyFE` 用浏览器完成 CodeBuddy OAuth 登录（token 与设备绑定、约 28 天过期，不能跨机器拷贝）。
> 2. 在该机器填 `NVIDIA_API_KEY`（环境变量或 `~/.dsh/.credentials.yaml` / `%USERPROFILE%\.dsh\.credentials.yaml`）。

完成后在 Claude Code 里用 `/model workbuddy/hy4flash-free` 和 `/model nvidia-group/__auto__` 切换。

## 前提澄清（常见问题）

**Q: 目标机器必须先装 DSH 和它的 NVIDIA 插件吗？**
不必。**CCR 是必须的**（核心网关，两个上游都挂在它上面）；但 **DSH 和 NVIDIA 插件都不是前提**——`nvidia-bridge/` 是纯 Node 程序，故障转移引擎代码已随仓库自带（`src/engine/group.js`），运行时不调用 DSH。真正需要的只有：Claude Code、CCR、Node ≥ 20（bridge 建议）、本仓库、WorkBuddy 账号、NVIDIA API Key。部署用的 AI 可以是那台机器上的 Claude Code 自己，也可以是 DSH 的 agent，都能读 `SKILL.md` 照做。

**Q: 机器上装了 WorkBuddy 客户端，还要单独做 CodeBuddy OAuth 吗？**
要。proxy 走自己的 OAuth2 设备码流程（`/v2/plugin/auth/state` → `/v2/plugin/auth/token`），凭证存在 proxy 自己的 `credentials/` 目录，**不读取 WorkBuddy 客户端的登录态**，也没有「从客户端导入 token」功能。好处是浏览器通常已登录同一账号，点「开始认证」基本是一键同意/扫码。每台机器各自走一遍是设计如此，token 不能跨机器拷贝。

**Q: 机器上已经装了 DSH 的 NVIDIA 插件，还要配 `NVIDIA_API_KEY` 环境变量吗？**
分情况——插件存 key 的位置和 bridge 读 key 的位置是**同一个文件**：
- 插件用 `credentials.set('NVIDIA_API_KEY', key)` 存进 `~/.dsh/.credentials.yaml`（Windows `%USERPROFILE%\.dsh\.credentials.yaml`）；
- bridge 的 `nim-client.js:11-18` 用 `os.homedir()` 读同一文件（或 `DSH_CREDENTIALS` 指向的 yaml），正则匹配 `NVIDIA_API_KEY:`。

| 场景 | 是否需要环境变量 |
| --- | --- |
| 本机已装 DSH + NVIDIA 插件且面板里填过 key | ❌ 不用，bridge 自动读凭据文件 |
| 新机器装了 DSH + 插件且已填 key | ❌ 不用 |
| 新机器没装 DSH / 插件 / 没填过 key | ✅ 要，设 `NVIDIA_API_KEY` 一次 |

补充：
- 环境变量优先级**高于**凭据文件（`nim-client.js:17`），两边都有时以环境变量为准——可用它覆盖成另一个 key，无需改 DSH 面板。
- 不想依赖 DSH 凭据文件时，用 `DSH_CREDENTIALS` 指向一个只含 `NVIDIA_API_KEY: xxx` 的 yaml 即可。
