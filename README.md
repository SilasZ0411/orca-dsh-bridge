# orca-dsh-bridge

将完整的 **DeepSeek Harness (`dsh`)** 配置、自定义模型网关与已安装插件（如 `ptc` 预设、`dsh-auto-memory`、`dsh-memory`、`dsh-agent-desktop`、MCP 服务等）无缝桥接到 **Orca 原生结构化对话界面（Native Chat）**，无需修改 Orca 或 DSH 安装包。

## 核心特性

- **一等公民 Native Chat 体验**：通过 Orca 官方 `Custom Command` 接入标准 ACP（Agent Client Protocol）原生槽位（**推荐 `Kilocode`**，亦兼容 **`Goose`**），获得原生流式回复、思考过程折叠、工具调用卡片、原生模型与按模型动态可选的推理强度菜单、模式切换与 `session/load` 历史回放。
- **<50ms 全量模型与推理强度发现**：实现 `models --verbose` 快速目录探测，在 `Kilocode` 槽位下无需预启动完整会话即可列出全部自定义/内置模型及其各自的推理强度档位（打开模型下拉框即可直接点选推理强度）。
- **100% 继承 DSH 原生能力与插件**：直接通过 DSH 官方导出的 `@deepseek-ai/dsh/profile-boot` 加载你本机激活的 DSH Profile（自动按 `desktop → dsh-tui → web → acp` 顺序发现，亦可通过 `ORCA_DSH_PROFILE` 指定），完整保留你已安装的全部记忆、桌面控制、PTC 代码执行和第三方插件，以及自定义 LLM Provider。
- **Stdout 隔离护盾**：启动前预加载 `bin/stdout-guard.mjs`，将第三方插件的杂项日志重定向至 `stderr`，保证 JSON-RPC 帧零污染。
- **零侵入 & 配套 Orca 插件**：不改动 Orca `app.asar` 或全局 `@deepseek-ai/dsh`；附带标准 Orca 侧边栏配套插件（`orca-plugin/`），可实时查看当前 DSH Profile、已继承插件、模型 Provider 摘要并一键启动对话或执行自检。

## 架构概览

```text
Orca Native Chat (Kilocode [推荐] / Goose ACP Slot, via official Custom Command)
  │  stdio JSON-RPC 2.0 (ACP v1) + `models --verbose` (<50ms catalog discovery)
  ▼
bin/orca-dsh-acp.cmd (.mjs)
  ├── bin/stdout-guard.mjs       # 抢占真实 stdout 给 ACP，重定向杂项日志到 stderr
  ├── bin/dsh-acp-runner.mjs     # 调用 @deepseek-ai/dsh/profile-boot 加载本机 DSH Profile
  ├── config/orca-acp-overlay.yml# 屏蔽 Web/TUI/遥测入口，挂载增强型 orca-acp 插件
  └── packages/dsh-acp-orca/     # 增强型 Cordis ACP 插件：
        • 实时流式 text-delta / reasoning-delta（带 commit 去重）
        • 双槽位自适应：Kilocode (provider/model + 全模型推理强度 + code/plan) & Goose (供应商前缀 + 3 档权限)
        • 工具分类 (read/edit/search/execute/fetch) + locations + _meta.goose.toolCall
        • session/load 历史回放 + session/delete 探针清理
```

## 环境要求

- **Node.js** `>= 22.19.0`（推荐与 DSH 一致的 Node 24+）
- 已全局安装 **DeepSeek Harness**：`npm i -g @deepseek-ai/dsh`
- **Orca Desktop** `>= 1.4.248`

## 1 分钟快速接入 Orca

### 1. 克隆仓库

```bash
git clone https://github.com/2548304342/orca-dsh-bridge.git
cd orca-dsh-bridge
```

### 2. 验证启动器版本号

```bash
# Windows
bin\orca-dsh-acp.cmd --version
# macOS / Linux
node bin/orca-dsh-acp.mjs --version
```

正常输出应为：`1.42.0`。

### 3. 在 Orca 中绑定 Native Chat 槽位（一次性配置）

1. 打开 **Orca → Settings → Agents → Kilocode**（**强烈推荐**：可在模型下拉菜单直接为所有模型点击选择多档推理强度，且 50ms 完成全量目录探测；如需兼容旧习惯，也可同时或单独绑定 **Goose**）。
2. 找到 **Custom Command**，填入本仓库启动器的绝对路径：
   - **Windows**：`<你的路径>\orca-dsh-bridge\bin\orca-dsh-acp.cmd`
   - **macOS / Linux**：`<你的路径>/orca-dsh-bridge/bin/orca-dsh-acp.mjs`（确保已 `chmod +x bin/orca-dsh-acp.mjs`）
3. 回到工作区新建一个 **Kilocode**（或 **Goose**）原生对话标签页——底层运行的均是你本机完整的 **DSH + 全部已安装插件与模型**。

### 环境变量（可选）

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `ORCA_DSH_PROFILE` | 强制指定要加载的 DSH Profile 名称 | 自动按 `desktop → dsh-tui → web → acp` 探测 |
| `ORCA_DSH_PROVIDERS` | 逗号分隔的供应商 ID 列表（如 `cpa`），用于只暴露指定供应商 | 全部供应商（或读取插件保存的过滤偏好） |
| `ORCA_DSH_SLOT` | 强制指定 ACP 方言 (`kilo` \| `goose`) | 在 Orca 下自动识别 |
| `ORCA_DSH_PREFS_PATH` | 自定义桥接偏好文件路径 | `~/.dsh/orca-bridge-prefs.json` |
| `ORCA_DSH_INSTALL_DIR` | 手动指定全局 `@deepseek-ai/dsh` 包目录 | 自动探测全局 npm 目录 |
| `ORCA_DSH_ACP_DEBUG` | 设为 `1` 时向 `stderr` 输出启动调试信息 | 未开启 |

## 配套 Orca 侧边栏插件（可选）

`orca-plugin/` 是一个标准的 Orca `trusted-worker` + 声明式组件侧边栏插件，提供：

- 当前激活的 DSH Profile、Agent 预设（如 `ptc`）、默认模型与权限档位总览
- **供应商 → 模型 → 推理强度二级联动选择器**：先选择 `CPA` / `DeepSeek 内置账号` / `DeepSeek API`，再浏览该供应商的模型列表与支持的多档推理强度，并可一键将原生下拉菜单过滤为仅显示当前供应商或设为新会话默认配置（仅读取元信息，绝不读取或暴露任何 API Key）
- 已安装 DSH 插件列表与模型配置概览
- 一键启动 DSH 原生对话（支持附带初始 Prompt）与一键自检（Smoke Test）
- 状态栏实时指示器与命令面板快捷命令

本地加载与验证命令：

```bash
# 校验、单测与面板渲染检查
npm run plugin:validate
npm run plugin:test
npm run plugin:check

# 加载到本机 Orca（首次运行会输出权限摘要与审批 fingerprint，确认后按提示加 --approve）
orca plugin dev load ./orca-plugin
```

## 测试与验证

```bash
# 运行离线单元测试（无需外部 LLM 服务，CI 默认执行）
npm test

# 运行完整端到端 ACP 实测（将真实启动本机 DSH Profile 并测试模型切换、流式对话、工具调用、历史回放与清理）
npm run verify:acp
```

## 配置 Gitee 自动镜像同步（可选）

仓库已内置 [`.github/workflows/sync-gitee.yml`](.github/workflows/sync-gitee.yml)，默认在未配置密钥时安全跳过；如需同步至 Gitee 供国内访问：

1. 在 Gitee 创建一个同名空仓库（如 `https://gitee.com/<你的用户名>/orca-dsh-bridge.git`），并在 Gitee 个人设置中生成一个拥有 `projects` 权限的私人令牌（Personal Access Token）。
2. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中新增两个 Secrets：
   - `GITEE_REPO_URL`：`https://gitee.com/<你的用户名>/orca-dsh-bridge.git`
   - `GITEE_TOKEN`：你的 Gitee 私人令牌
3. 之后每次向 GitHub `main` 分支或 Tag 推送时，GitHub Actions 将自动镜像同步到 Gitee。

## 安全与隐私说明

- 所有 DSH API Key、Token 与凭据均保存在你本机的 DSH 配置中，本桥接器与配套插件**不会**收集、打印或上报任何密钥。
- 不修改 Orca 应用本体或全局 `@deepseek-ai/dsh` 源码，升级 Orca 或 DSH 后无需重新打补丁。

## License

[MIT](./LICENSE)
