# YOSO Gallery

> MCP Server 展示仓库 — 由 [YOSO 浏览器扩展](https://github.com/YlAN9854/YosoMCP) 录制并导出

本仓库集中存放从 YOSO 扩展导出的 MCP Server，供学习和交流使用。每个子目录对应一个独立站点的 MCP Server，可接入任意支持 stdio 传输的 MCP 客户端（如 Cursor、Claude Code、Windsurf 等）。

---

## 已收录的 MCP Server

| 目录 | 目标站点 | 工具数 | 主要功能 |
|------|----------|--------|----------|
| `siliconflow-mcp-server/` | SiliconFlow Cloud | 2 | 查询账户余额与代金券余额 |
| `zhihu-mcp-server/` | 知乎 | 2 | 搜索提取文章、创建想法草稿 |
| `xiaohongshu-mcp-server/` | 小红书 | 4 | 创建图文/视频/长文草稿，搜索提取笔记 |

各 Server 的详细用法、参数说明和客户端配置，请参阅对应目录下的 `README.md`。

---

## 重要声明与使用警告

### 1. Session Broker 会话文件以明文存储

每个 MCP Server 使用 **Session Broker** 机制，将在目标网站登录后的 Cookie 等会话信息保存为 JSON 文件，路径如下：

```
~/.yoso/session-broker/v1/<站点名>-session.json
```

| Server | Session 文件 |
|--------|-------------|
| siliconflow | `siliconflow-session.json` |
| zhihu | `zhihu-session.json` |
| xiaohongshu | `xiaohongshu-session.json` |

**风险提示**：这些文件以明文存储认证 Cookie。若被他人访问，可能导致账户被盗用。请妥善保管文件，并注意本地电脑的安全。

### 2. 首次使用需要配置会话文件

这些 MCP Server 并非开箱即用 — 它们依赖有效的登录会话来执行浏览器自动化。**首次使用前**，必须按以下步骤准备会话文件：

**步骤一：安装 YOSO 扩展**

请参考 [YOSO 扩展仓库](https://github.com/YlAN9854/YosoMCP) 的说明，安装并配置 YOSO 扩展。

**步骤二：在目标站点登录**

用 Chrome 打开目标网站（如 `cloud.siliconflow.cn`），完成正常登录。

**步骤三：导出 Playwright Session 文件**

在 YOSO 扩展中，将当前标签页的登录态导出为 Playwright Storage State 文件。

**步骤四：将文件放入正确目录**

将导出的 Session 文件复制到 Session Broker 对应路径：

- **Windows**: `C:\Users\<你的用户名>\.yoso\session-broker\v1\`
- **macOS / Linux**: `~/.yoso/session-broker/v1/`

文件名需与上表对应（如 siliconflow 用 `siliconflow-session.json`）。

**步骤五：启动 MCP Server**

确认 Session 文件存在后，即可按各子目录 README 中的说明启动 Server。

### 3. 发布类工具目前仅支持「保存草稿」

`zhihu_create_pin_draft`、`xiaohongshu_create_long_post`、`xiaohongshu_create_image_post`、`xhs_upload_video_draft` 等工具在工作流录制时，末级按钮选择的是**「暂存离开」或「保存草稿」**，而非「发布」。

这意味着：
- 内容会被保存为草稿状态，不会直接发布到目标平台。
- 如果需要真正发布，需由用户在目标平台的网页界面中手动完成最终发布操作。

### 4. 法律声明

> **本项目仅供学习交流使用，请勿用于任何非法或违反网站服务条款的目的。因滥用本项目导致的任何法律责任，由使用者自行承担。**

MCP Server 是 YOSO 扩展导出的自动化工具，仅作为技术演示和学习交流之用。严禁将其用于：
- 违反目标网站服务条款的爬取、批量发布等行为
- AI 生成内容（尤其是冒充用户原创）的自动发布
- 任何形式的账户盗用或未授权操作

使用前请自行了解并遵守各目标平台的使用协议和条款。

---

## 环境要求

| 依赖 | 版本要求 |
|------|----------|
| [Node.js](https://nodejs.org/) | ≥ 18.0.0 |
| npm | ≥ 9.0.0（随 Node.js 自带）|
| Chromium | 由 Playwright 自动安装 |

各 Server 的完整环境配置请参阅对应子目录的 README。

---

## 项目关系

```
YOSO 扩展 (YosoMCP)
    │
    ├── 录制浏览器操作，生成操作树
    ├── 支持导出为 MCP Server 代码
    └── 支持导出 Session (Playwright Storage State)
              │
              ▼
    YOSO Gallery（本仓库）
              │
              ├── siliconflow-mcp-server/
              ├── zhihu-mcp-server/
              └── xiaohongshu-mcp-server/
```

- **YOSO 扩展仓库**：[YlAN9854/YosoMCP](https://github.com/YlAN9854/YosoMCP)

---

## 接入 MCP 客户端

各子目录的 README 中有针对不同客户端的详细配置说明：

- **Cursor** — `.cursor/mcp.json`
- **Claude Code / Claude Desktop** — MCP 配置文件
- **Windsurf (Codeium)** — `~/.codeium/windsurf/mcp_config.json`
- **Continue.dev** — `~/.continue/config.json`

通用配置模式均为 stdio 传输，使用 `npx tsx /path/to/mcp-server.ts` 启动。

---

## 稳定性说明

这些 MCP Server 由 YOSO 扩展根据录制时的网页状态自动生成，仅代表录制那一刻的网站操作流程。由于：

- 目标网站的 HTML 结构、CSS 选择器可能随时变更
- 登录态可能过期
- 网站可能加入反爬或人机验证机制

因此**不保证**这些 Server 长期可用。如遇失效，请使用 YOSO 扩展在目标网站重新录制并导出新的 Server。
