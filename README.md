# ToolAnySite

**把不愿做连接器改造的内网网页系统，一次性变成纯 HTTP 秒级直调、且 MCP 工具永不膨胀的能力底座。**

本项目基于 [goodnight000/api-anything](https://github.com/goodnight000/api-anything)（MIT）核心引擎深度定制，专为企业内网统一 SSO 环境与跨 Agent 平台（`pfm_jiuwen` / `JiuwenSwarm` / Claude Code / Cursor）打造：

- **MCP 永不膨胀（Fixed Meta-Tools）**：对外恒定只暴露固定元工具（`list_sites`、`find_sites`、`list_operations`、`call_operation`、`call_batch`、`get_result`、`login`、`learn_site`；写操作默认物理关闭），接入 2 个系统与接入 200 个内网系统占用的模型上下文完全相同。
- **默认直接弹窗登录统一 SSO**：CLI 与 MCP 的 `login` 均默认直接拉起本机持久化真实浏览器窗口（共享 `.runtime/home` Profile，登录一次统一内网 SSO，同域系统自动带票换取局部会话，关窗自动加密保存）。
- **全面放行内网地址 + 物理切断公网外连**：原生支持内网 `http://`、`https://`、私网 IP（`10.x` / `172.16.x` / `192.168.x` / `127.0.0.1`）与内网域名；默认硬锁 `localOnly = true` 并清空公网娱乐站点，零数据外发。
- **跨系统业务 Skill 零嵌套串联**：业务方编写的 `SKILL.md` 可在同一回合通过 `call_batch` 并发拉取多个内网系统的精简字段（`view.fields`），告别 `Skill 调 Skill` 子 Agent 开销与每次拉起 Playwright 的资源消耗。

## 目录结构

```text
ToolAnySite/
├── src/                        # 内网定制版核心引擎（默认弹窗登录、localOnly 硬锁、pack-skill 打包器）
├── sites/                      # 团队 Git 共享的内网系统声明式配方（纯符号引用，零明文 Cookie）
├── scripts/
│   ├── promote-site.ts         # 将个人新扒站点经密钥扫描脱敏后晋升至 sites/
│   └── hub-template.py         # 大图书馆 Skill ZIP 内置零依赖 Python 3 执行引擎模板
├── skills/tool-anysite/        # 配合 MCP 模式使用的中文内网查询与扒站 SOP Skill
│   ├── SKILL.md                # 查询与跨系统批量串联规范
│   └── references/authoring.md # 五步扒站与脱敏入库 SOP
├── docs/manual.html            # 图文并茂的底层架构原理与完整实操说明书（交互式 HTML）
├── examples/intranet-demo-e2e.ts # 本地双内网系统模拟靶场 + Skill ZIP Python 端到端验收
└── .runtime/home/              # (已 gitignore) 本地加密会话与持久化浏览器 Profile
```

## 快速开始

环境要求：`Node.js >= 22.13` 以及本机已安装任意 Chromium 内核浏览器（Edge / Chrome）。

```bash
npm install
npm run check
npm run build

# 一键跑通本地双内网模拟站点（Playwright 自动学习 -> 关掉浏览器纯 HTTP tier:1 批量并发串调）
npm run demo:e2e
```

## 日常接入一个新内网网页系统

```powershell
# 1. 默认直接弹出真实浏览器窗口，登录一次统一内网 SSO 后关窗
node dist/cli.js login "http://mes.intra.local/orders" --site mes

# 2. 自动用两组参数打开页面抓包差分，提取接口、参数槽位与字段裁剪配方
node dist/cli.js add mes queryOrders --trigger "http://mes.intra.local/orders?line={line}" --example line=A1 --example2 line=B2 --pick orderId,line,product,qty,status

# 3. 强制纯 HTTP（--max-tier 1，不启动浏览器）验证直调
node dist/cli.js call mes queryOrders line=C3 --max-tier 1

# 4. 脱敏扫描并晋升至团队共享目录 sites/mes.json
node dist/cli.js promote mes

# 5. 一键导出“分层大图书馆 Skill ZIP”（可直接上传 pfm_jiuwen Skill 中心或放入 JiuwenSwarm）
node dist/cli.js pack-skill --name intranet-library --out dist/intranet-library.zip --dir dist/unpacked
```

> 详细架构原理与图文实操手册请打开 `docs/manual.html`。

## 挂载方式

### 1. 标准 `stdio` MCP（适用于 `JiuwenSwarm` 桌面端 / Claude Code / IDE）

```json
{
  "mcpServers": {
    "tool-anysite": {
      "command": "node",
      "args": ["D:/myproject/ToolAnySite/dist/cli.js", "mcp"]
    }
  }
}
```

### 2. Streamable HTTP MCP + REST API（适用于 `pfm_jiuwen` / 跨语言脚本）

```bash
npm run serve -- --host 127.0.0.1 --port 8787
```
同时暴露 `/mcp`（Streamable HTTP MCP）、`POST /v1/call/{site}/{op}`、`POST /v1/batch` 与 `/openapi.json`。

## License

MIT（核心引擎源自 [goodnight000/api-anything](https://github.com/goodnight000/api-anything)，保留完整版权声明）。
