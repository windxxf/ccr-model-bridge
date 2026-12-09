---
name: ccr-model-bridge
description: "把 WorkBuddy 订阅和 NVIDIA 自动模型组通过 claude-code-router (CCR) 接进 Claude Code，并用 /model 临时切换。适用于 Windows / macOS / Linux。当用户说'让 Claude Code 用 WorkBuddy 模型'、'配置 CCR 模型切换'、'把这套桥接搬到另一台机器'、'/model 切换 nvidia 和 workbuddy' 时使用。Use when setting up Claude Code to reach WorkBuddy and NVIDIA models through CCR on any OS."
---

# CCR 模型桥接：WorkBuddy + NVIDIA 自动模型组

让本地 **Claude Code** 通过一个 CCR 网关（默认 `127.0.0.1:3456`）同时使用两个模型后端，用 `/model` 临时切换：

- **WorkBuddy / CodeBuddy 订阅**（便宜模型，如 `hy4flash-free`）→ 走 workbuddy-api-proxy
- **NVIDIA NIM 自动模型组**（`__auto__` 自动故障转移 + 半截自动续写）→ 走本包内的 nvidia-bridge

架构：

```
Claude Code  ──► CCR :3456
                    ├─► workbuddy-api-proxy :3088   (/codebuddy/v1)
                    └─► nvidia-bridge :3460          (/v1/models, /v1/chat/completions)
```

## 前置条件

1. **Node.js ≥ 18**（NVIDIA bridge 建议 ≥ 20）。`node -v` 检查。
2. **claude-code-router (CCR)** 已安装；Claude Code 的 `ANTHROPIC_BASE_URL` 指向 CCR（通常是 wrapper 自动设置）。**CCR 是唯一硬性软件前提**——两个上游都挂在它上面。
3. 已有一个 **WorkBuddy / CodeBuddy 订阅账号**和一个 **NVIDIA NIM API Key**（免费即可）。
4. **DSH 和 NVIDIA 插件都不是前提**：`nvidia-bridge/` 是纯 Node 程序，故障转移引擎已随仓库自带（`src/engine/group.js`），运行时不调用 DSH。部署用的 AI 可以是目标机器上的 Claude Code 自己，也可以是 DSH 的 agent，都能读本 skill。

## 哪些能搬、哪些必须在新机器重做

| 组件 | 能否直接拷贝 | 说明 |
|---|---|---|
| 本 skill 目录（含 nvidia-bridge） | ✅ | 复制到目标机器即可 |
| workbuddy-api-proxy 项目 | ✅ 从 GitHub clone | 自带 Windows `启动代理.bat` / `startup.ps1` |
| WorkBuddy accessToken | ❌ 不能拷 | 与设备绑定、约 28 天过期 → 在新机器上用 proxy 的 OAuth 面板**重新登录** |
| NVIDIA API Key | ❌ 不要拷 | 在新机器上填环境变量或 DSH 凭据文件 |
| CCR 配置 | ❌ 不要拷 sqlite | 路径/机器相关，按下面步骤重建 provider |

## 步骤 1：部署 WorkBuddy proxy（提供 `/codebuddy/v1`）

```bash
git clone https://github.com/Ka9e12/workbuddy-api-proxy.git
cd workbuddy-api-proxy
npm install
npm start          # Windows 可直接双击 启动代理.bat
```

- 启动后打开 `http://127.0.0.1:3088/codebuddyFE`，点「开始认证」完成 **CodeBuddy OAuth 登录**（唯一需要人工点浏览器的步骤）。
  - **即使目标机器已装 WorkBuddy 客户端并已登录，这一步也不能省**：proxy 走自己的 OAuth2 设备码流程（`/v2/plugin/auth/state` → `/v2/plugin/auth/token`），凭证存在自己 `credentials/` 目录，不读取客户端登录态、也无「从客户端导入 token」功能。浏览器通常已登录同一账号，点「开始认证」基本是一键同意/扫码。每台机器各自认证一次，token 不能跨机器拷贝。
- 在面板「API Keys」卡片新建一个 key，记下 `sk-xxx`（后面 CCR 要用）。
- 面板右上角可切换「国内站 / 国际站」；两个站都能用，key 通用。
- 验证：`curl http://127.0.0.1:3088/codebuddy/v1/models -H "Authorization: Bearer sk-xxx"` 应返回模型列表。
- 端点备忘：OpenAI Chat 用 `/codebuddy/v1`，Anthropic 用 `/codebuddy/anthropic`（**结尾不带 `/v1`**，客户端会自己拼）。

## 步骤 2：部署 NVIDIA bridge（提供 `__auto__` 自动模型组）

1. 把本目录下的 `nvidia-bridge/` 整个复制到目标机器，例如 `%USERPROFILE%\nvidia-bridge`。代码已做跨平台处理，无硬编码 Mac 路径。
2. 配置 NVIDIA Key（二选一）：
   - 环境变量 `NVIDIA_API_KEY=你的key`；或
   - DSH 凭据文件 `%USERPROFILE%\.dsh\.credentials.yaml`（mac/Linux `~/.dsh/.credentials.yaml`），写入 `NVIDIA_API_KEY: 你的key`。
   - **若目标机器已装 DSH 的 NVIDIA 插件并在面板里填过 key，环境变量可以省**：插件用 `credentials.set('NVIDIA_API_KEY', key)` 存进的就是上面那个凭据文件，bridge 的 `nim-client.js:11-18` 用 `os.homedir()` 读的也是同一文件，会自动拿到。仅当该机器没装 DSH / 插件 / 没填过 key 时才必须设环境变量。环境变量优先级高于凭据文件（`nim-client.js:17`），可用它覆盖成另一个 key；也可用 `DSH_CREDENTIALS` 指向只含 `NVIDIA_API_KEY: xxx` 的 yaml。
3. 启动：

```bash
cd nvidia-bridge
npm start                      # 默认监听 127.0.0.1:3460
# 自定义端口/参数：BRIDGE_PORT=3460 BRIDGE_MAX_TOKENS=32768 npm start
```

4. 验证：

```bash
curl http://127.0.0.1:3460/health
# keyConfigured 应为 true
curl http://127.0.0.1:3460/v1/models
# 应看到 nvidia/nemotron-3.5-lightning-30b-a3b 等成员
```

> 开机自启：Windows 用「任务计划程序」指向 `node ...\nvidia-bridge\src\index.js`；macOS 用 launchd plist（可参照原工程）；Linux 用 systemd。

## 步骤 3：在 CCR 里登记两个 provider

CCR 真实配置在 `~/.claude-code-router/config.sqlite`（Windows 为 `%USERPROFILE%\.claude-code-router\config.sqlite`），**不是 `config.json`**。备份后用 `ccr ui` / CCR Web 界面加两条 provider（也可直接改 sqlite 的 `app_config` 表 key=`default` 的 `value_json`）：

```json
{
  "name": "workbuddy",
  "api_base_url": "http://127.0.0.1:3088/codebuddy/v1/chat/completions",
  "api_key": "sk-（步骤1拿到的key）",
  "models": ["hy4flash-free", "glm-5.3"]
}
```

```json
{
  "name": "nvidia-group",
  "api_base_url": "http://127.0.0.1:3460/v1/chat/completions",
  "api_key": "sk-bridge-local",
  "models": ["__auto__"]
}
```

- 如果 bridge 启动时设了 `BRIDGE_API_KEY`，`nvidia-group` 的 `api_key` 要与之相同；否则任意占位值即可。
- **把所有 provider 的 `enabled` 设为 `true`**（若有该字段），否则 CCR 会报 `No available models`。
- 重启网关：`ccr start --gateway --no-open`（或 `ccr restart`）。
- 关键坑：CCR daemon 与 CLI 可能用了不同 Node 版本导致 better-sqlite3 ABI 报错。确保 CLI 与 daemon 用同一个 Node 版本（Mac 上实测要用 `PATH=<node22路径>:$PATH ccr start`）。

## 步骤 4：在 Claude Code 里用 /model 切换

设好 `ANTHROPIC_BASE_URL=http://127.0.0.1:3456` 后，在 Claude Code 会话里：

```
/model workbuddy/hy4flash-free        # 走 WorkBuddy 便宜模型
/model nvidia-group/__auto__          # 走 NVIDIA 自动模型组
```

CCR 会把 `provider,model` 归一成 `provider/model`，两种写法都行。

## 测试命令（在 CCR 网关上直接打）

```bash
# 用 CCR 的 local gateway key（x-api-key），Anthropic 协议
curl http://127.0.0.1:3456/v1/messages \
  -H "x-api-key: <你的CCR-local-key>" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"workbuddy/hy4flash-free","max_tokens":1024,"messages":[{"role":"user","content":"Reply with exactly: PONG"}]}'

# nvidia-group 把 model 换成 nvidia-group/__auto__
```

## 已知坑（务必遵守）

1. **`hy4flash-free` 的 `max_tokens` 必须 ≥ 512**：给 48 会 502（`OpenAI response does not contain text output`，思考把预算吃光、content 为 null）。正常对话默认预算足够，只有极小 max_tokens 测试会踩。
2. **CCR 只认 sqlite 配置**：改 `config.json` 不生效；`saveConfig` 在 Node 版本不匹配时也会失败。
3. **别用自定义 `ANTHROPIC_BASE_URL` 绕过 CCR**：否则两个模型组分不到同一个网关，/model 切换失效。
4. **NVIDIA bridge 的 key**：优先 `NVIDIA_API_KEY` 环境变量；否则读 `%USERPROFILE%\.dsh\.credentials.yaml`。两者都没有则 `/health` 显示 `keyConfigured:false`，请求会 401。
5. **OAuth 登录必须人工**：WorkBuddy 登录那一步跳浏览器，AI 无法代点，需用户自己完成。

## 给 AI 执行者的提示

如果在 Windows 上由 AI agent 执行本 skill，请按顺序完成步骤 1→2→3→4；**步骤 1 的 OAuth 登录**和**NVIDIA Key**需要向用户索取或让用户手动完成，不要猜测或复用其他机器的凭据。完成后用步骤 4 的测试命令确认两条链路都返回 200。
