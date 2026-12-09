# 将内外部网页系统扒成永久复用的轻量接口并导出 `anysite-connect`（Authoring SOP）

当需要为新网站（企业内网 Web 系统或外部公网网站）建立多个接口、处理点击/输入触发的 SPA 请求、并将配方脱敏汇总进生产连接器 `anysite-connect` 时，在 `D:\myproject\ToolAnySite` 下执行以下六步标准流程：

## 1. 对齐目标操作签名

先确认业务需要向该网站提哪几类问题、每次变化的参数是什么、需要保留哪几个核心业务字段。
将每个查询收敛为清晰签名：`opName(inputs) -> fields`（例如 `queryOrders(line) -> orderId, line, product, qty, status`）。

## 2. 默认弹窗登录（无需 `--window`）

```powershell
node dist/cli.js login "http://mes.intra.local/portal" --site mes
```

- 自动弹出本机真实 Chrome / Edge 浏览器窗口，完成统一 SSO 登录（密码 / 扫码 / 2FA）后**关闭该浏览器窗口**。
- 新增认证 Cookie 自动加密保存在 `.runtime/home/sessions/mes.json`；后续同 SSO 域的其他内网站点开窗自动带票通行。*(无需登录的公网网站可跳过此步。)*

## 3. 抓流量探查候选接口与瘦身配方（Capture）

```powershell
# URL 直接带查询参数的页面
node dist/cli.js capture "http://mes.intra.local/orders?line=A1" --example line=A1 --outline

# 需要先在输入框打字、点查询按钮才发请求的 SPA 页面
node dist/cli.js capture "http://mes.intra.local/orders" --steps "[{\"action\":\"fill\",\"selector\":\"#line-input\",\"value\":\"A1\"},{\"action\":\"click\",\"selector\":\"#search-btn\"}]" --example line=A1 --outline
```

从输出的 `candidates` 中挑选携带示例参数的核心数据接口；`outline` 会直接给出推荐的 `--extract` 列表路径、`--embedded` 内嵌正则与 `--pick` 字段裁剪建议。

## 4. 双样本差分生成零明文配方（Add）

提供两组会返回不同结果的真实输入（`--example` 与 `--example2`），自动差分定位参数槽位并将 Cookie / 动态认证头转化为 `cookie:<name>` / `session:<header>` 抽象引用：

```powershell
node dist/cli.js add mes queryOrders --trigger "http://mes.intra.local/orders?line={line}" --example line=A1 --example2 line=B2 --extract data.records --pick orderId,line,product,qty,status --description "按产线查询 MES 生产排产订单"
```

## 5. 纯 HTTP 冒烟验证与脱敏入库（Verify & Promote）

```powershell
# 1. 强制纯 HTTP（--max-tier 1，禁止启动浏览器）实测直调
node dist/cli.js call mes queryOrders line=C3 --max-tier 1

# 2. 写入回归检查并校验
node dist/cli.js check mes queryOrders line=C3 --expect result
node dist/cli.js verify mes

# 3. 反向密钥扫描脱敏后晋升至团队共享目录 sites/mes.json
node dist/cli.js promote mes
```

## 6. 一键合并更新唯一生产连接器 `anysite-connect`（Skill ZIP + 独立 MCP 包）

每次有新网站通过 `promote` 进入 `sites/*.json` 后，运行标准打包命令（**严禁传 `--name <单站名>` 或 `--sites <单站>` 拆成单站包**）：

```powershell
# 交付物 A：导出生产查站总 Skill 包 -> dist/anysite-connect.zip (及 dist/unpacked/anysite-connect/)
node dist/cli.js pack-skill --dir dist/unpacked

# 交付物 B：导出零依赖独立生产 MCP Server 包 -> dist/anysite-connect-mcp.zip (及 dist/unpacked/anysite-connect-mcp/)
node dist/cli.js pack-mcp --dir dist/unpacked
```

无论累计扒了 1 个还是 200 个网站，生产侧永远只需更新同一个 **`anysite-connect`** Skill 或 **`anysite-connect`** MCP Server，所有上层业务编排 Skill 零修改自动获得新网站连接能力。
