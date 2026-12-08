# 将内网网页系统扒成永久复用的轻量接口（Authoring SOP）

当需要为新内网系统建立多个接口、处理点击/输入触发的 SPA 请求、或将个人学会的配方脱敏沉淀进团队 Git 仓库 `sites/` 时，使用以下 CLI 五步标准流程（`npm run cli -- <command>` 或 `tool-anysite <command>`）。

## 1. 对齐目标操作签名

先确认业务需要向该内网系统提哪几类问题、每次变化的参数是什么、需要保留哪几个核心业务字段。
将每个查询收敛为一个清晰签名：`opName(inputs) -> fields`（例如 `queryOrders(line, status) -> orderId, line, product, qty, status`）。注意把网页里需要先查下拉框字典的逻辑一并摸清，避免暴露无意义的内部 UUID。

## 2. 默认弹窗登录统一内网 SSO

直接运行（无需加 `--window`，已默认直接弹出持久化真实浏览器窗口）：

```bash
npm run cli -- login "http://intranet-system.local/portal" --site mes
```

- 在弹出的浏览器窗口中完成一次公司统一 SSO 登录（密码 / 扫码 / 2FA），看到正常业务页面后**关闭该浏览器窗口**。
- 工具会自动提取新增认证 Cookie 并加密保存在 `.runtime/home/sessions/mes.json`。后续同 SSO 域的其他内网站点开窗将自动携带统一 SSO 票据。

## 3. 抓流量探查候选接口与瘦身配方（Capture）

```bash
npm run cli -- capture "http://intranet-system.local/orders?line=A1" --example line=A1 --outline
```

- 若 SPA 页面需要点击菜单或在输入框打字后才发 Ajax 请求，使用 `--steps`：
  ```bash
  npm run cli -- capture "http://intranet-system.local/orders" \
    --steps '[{"action":"fill","selector":"#line-input","value":"A1"},{"action":"click","selector":"#search-btn"}]' \
    --example line=A1 --outline
  ```
- 从输出的 `candidates` 中挑选携带了示例参数（`carries`）的核心 JSON 数据接口；`outline` 会直接给出推荐的 `--extract` 数组路径与 `--pick` 字段裁剪建议（自动剔除几十个前端 UI 冗余字段）。

## 4. 双样本差分生成零明文配方（Add）

提供两组会返回不同结果的真实输入（`--example` 与 `--example2`），自动差分定位参数槽位并将 Cookie / 动态认证头转化为 `cookie:<name>` / `session:<header>` 抽象引用：

```bash
npm run cli -- add mes queryOrders \
  --trigger "http://intranet-system.local/orders?line={line}" \
  --example line=A1 \
  --example2 line=B2 \
  --extract data.records \
  --pick orderId,line,product,qty,status \
  --description "按产线查询 MES 生产排产订单"
```

- 若自动选错了请求，无需重开浏览器，直接复用上一步的 `captureId`：`npm run cli -- add mes queryOrders --from <captureId> --pick-request <id> --pick ...`。

## 5. 纯 HTTP 验证与脱敏入库共享（Verify & Promote）

1. 用第三组全新参数强制走 `--max-tier 1`（**纯 HTTP 直连，禁止启动浏览器**）实测：
   ```bash
   npm run cli -- call mes queryOrders line=C3 --max-tier 1
   ```
   确认输出 `ok: true` 且 `tier: 1`（百毫秒级返回裁剪后的干净 JSON）。
2. 写入回归检查用例并执行校验：
   ```bash
   npm run cli -- check mes queryOrders line=C3 --expect result
   npm run cli -- verify mes
   ```
3. **一键脱敏晋升至团队共享 `sites/` 目录**：
   ```bash
   npm run cli -- promote mes
   ```
   `promote` 会自动剥离所有实时会话值并进行反向密钥扫描，确认零明文 Cookie/Token 泄露后写入仓库 `sites/mes.json`。此后任何业务 `SKILL.md`、`pfm_jiuwen` 或 `jiuwenswarm` 均可直接通过固定元工具秒级调用。
