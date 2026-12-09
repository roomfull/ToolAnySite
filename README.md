# ToolAnySite

**把不愿做连接器改造的内网业务系统与外部网站，一次性变成纯 HTTP 秒级直调、且工具永不膨胀的统一连接器 `anysite-connect`。**

本项目基于 [goodnight000/api-anything](https://github.com/goodnight000/api-anything)（MIT）核心引擎深度定制，严格区分**「研发造枪端（`anysite-builder`）」**与**「生产查站连接端（`anysite-connect`）」**，面向企业统一 SSO 环境与跨 Agent 平台（`pfm_jiuwen` / `JiuwenSwarm` / Claude Code / Cursor）打造：

- **清晰的三层职责与命名体系**：
  1. **工程底座 CLI（`tool-anysite`）**：双样本流量差分引擎、默认弹窗 SSO 登录、反向扫密脱敏与双打包器。
  2. **本机扒站研发端（`anysite-builder`）**：`skills/anysite-builder/` + 本机研发 MCP（`node dist/cli.js mcp`），供开发者在本地驱动真实浏览器扒新网站并沉淀到 `sites/*.json`。
  3. **生产查站连接端（`anysite-connect`）**：无论扒了 1 个还是 200 个内/外网网站，永远一键汇总导出为**同一个**生产连接器：
     - **Skill 形态**：`dist/anysite-connect.zip`（`node dist/cli.js pack-skill`），分层渐进式加载，直接上传 `pfm_jiuwen` Skill 中心或放入 `JiuwenSwarm` `skills/`；
     - **独立 MCP 形态**：`dist/anysite-connect-mcp.zip`（`node dist/cli.js pack-mcp`），零第三方依赖、零浏览器（仅 ~25 KB Python 3 标准库内核），同时支持 `stdio`（兼容 `pfm_jiuwen` 托管 Python `stdio` MCP 请求级 SSO Cookie 自动注入）与 `--http`（Streamable HTTP `/mcp` + REST `/v1/*`）。
- **默认直接弹窗登录统一 SSO + 全面支持内外网地址**：CLI 与研发 MCP 的 `login` 均默认直接拉起本机持久化真实浏览器窗口（共享 `.runtime/home` Profile，登录一次统一 SSO 同域系统自动带票通行），原生支持内网 `http://`、私网 IP、内网域名及外部公网站点；默认硬锁 `localOnly = true`，零数据外发。

## 目录结构

```text
ToolAnySite/
├── src/                           # 核心引擎（默认弹窗登录、localOnly 硬锁、pack-skill / pack-mcp 双打包器）
├── sites/                         # 团队 Git 共享的已接入网站声明式配方（纯符号引用，零明文 Cookie）
├── scripts/
│   ├── promote-site.ts            # 将新扒网站经密钥扫描脱敏后晋升至 sites/
│   ├── hub-template.py            # anysite-connect 零依赖 Python 3 纯 HTTP 单站/跨站并发执行内核
│   └── mcp-server-template.py     # anysite-connect-mcp 零依赖 Python 3 双协议 (stdio + HTTP /mcp) 服务内核
├── skills/anysite-builder/        # 开发者本机扒站造接口研发 Skill（区分于生产导出的 anysite-connect）
│   ├── SKILL.md                   # 本机扒站与维护规范
│   └── references/authoring.md    # 六步扒站与双包导出 SOP
├── docs/manual.html               # 图文并茂的底层架构原理与完整实操说明书（交互式 HTML）
├── examples/intranet-demo-e2e.ts  # 双模拟内网站点 + anysite-connect Skill & MCP 全链路自动化验收
└── .runtime/home/                 # (已 gitignore) 本地加密会话与持久化浏览器 Profile
```

## 快速开始

环境要求：`Node.js >= 22.13`、本机已安装任意 Chromium 内核浏览器（Chrome / Edge，仅扒站期使用）及 `Python 3.9+`（验证导出的生产包）。

```powershell
npm install
npm run check
npm run build

# 一键跑通双模拟站点自动扒取 -> 纯 HTTP 直连 -> anysite-connect Skill ZIP 与独立 MCP Server 全套验收
npm run demo:e2e
```

## 日常接入一个新网站并更新生产连接器

```powershell
# 1. 默认直接弹出真实浏览器窗口，登录一次统一 SSO 后关窗（无需登录的公网站点可跳过）
node dist/cli.js login "http://mes.intra.local/orders" --site mes

# 2. 双样本打开页面抓包差分，提取接口、参数槽位与字段裁剪配方
node dist/cli.js add mes queryOrders --trigger "http://mes.intra.local/orders?line={line}" --example line=A1 --example2 line=B2 --pick orderId,line,product,qty,status

# 3. 强制纯 HTTP（--max-tier 1，不启动浏览器）验证直调
node dist/cli.js call mes queryOrders line=C3 --max-tier 1

# 4. 脱敏扫描并晋升至团队共享目录 sites/mes.json
node dist/cli.js promote mes

# 5A. 导出生产查站总 Skill ZIP -> dist/anysite-connect.zip (直接上传 pfm_jiuwen Skill 中心或放入 JiuwenSwarm)
node dist/cli.js pack-skill --dir dist/unpacked

# 5B. 导出零依赖独立生产 MCP Server 包 -> dist/anysite-connect-mcp.zip (支持 stdio 与 --http /mcp)
node dist/cli.js pack-mcp --dir dist/unpacked
```

> 详细架构原理、三层命名对照与图文实操手册请打开 `docs/manual.html`。

## 生产与研发 MCP 挂载示例

### 1. 生产独立 MCP 包（`anysite-connect-mcp`，零 Node / 零浏览器依赖）

```json
{
  "mcpServers": {
    "anysite-connect": {
      "command": "python",
      "args": ["D:/myproject/ToolAnySite/dist/unpacked/anysite-connect-mcp/server.py"]
    }
  }
}
```
或启动 Streamable HTTP MCP + REST 网关：`python dist/unpacked/anysite-connect-mcp/server.py --http --host 127.0.0.1 --port 8787`。

### 2. 开发者本机扒站研发 MCP（`anysite-builder`，含弹窗登录与 `learn_site` 扒站）

```json
{
  "mcpServers": {
    "anysite-builder": {
      "command": "node",
      "args": ["D:/myproject/ToolAnySite/dist/cli.js", "mcp"]
    }
  }
}
```
*(若希望直接用本机 Node 进程预览只读生产连接态，加 `--prod` 参数即可切换为 `anysite-connect` 只读模式。)*

## License

MIT（核心引擎源自 [goodnight000/api-anything](https://github.com/goodnight000/api-anything)，保留完整版权声明）。
