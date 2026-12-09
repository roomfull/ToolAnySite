/**
 * End-to-End Intranet Workflow Verification for ToolAnySite:
 * 1. Verifies pure intranet isolation (`localOnly() === true`) & default `window` login behavior on MCP.
 * 2. Starts a lightweight local intranet mock server simulating two internal web apps (`mes-demo` & `erp-demo`)
 *    gated by a unified intranet SSO cookie (`INTRA_SSO`) and returning bloated frontend JSON.
 * 3. Uses real Playwright browser traffic learning (`learn_site` over MCP on `http://127.0.0.1`) to learn both sites
 *    and promotes sanitized specs to an isolated `sites/` directory (verifying zero plaintext cookie leakage).
 * 4. Verifies MCP `tools/list` count stays strictly constant (`O(1)` meta-tools, zero tool bloat as sites grow).
 * 5. Calls both systems concurrently via `call_batch` & `callOperation` capped at `maxTier: 1` (100% plain HTTP,
 *    zero browser launch) with `view.fields` slimming.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const tempRoot = mkdtempSync(join(tmpdir(), "tool-anysite-e2e-"));
const tempHome = join(tempRoot, "home");
const tempSites = join(tempRoot, "sites");
mkdirSync(tempSites, { recursive: true });
process.env.TOOL_ANYSITE_HOME = tempHome;

const SSO_COOKIE_NAME = "INTRA_SSO";
const SSO_COOKIE_SECRET = "sso_ticket_zhangsan_ultra_secret_9527";

const MES_DATA: Record<string, Array<Record<string, unknown>>> = {
  A1: [
    {
      orderId: "MO-2026-101",
      line: "A1",
      product: "OpticalModule-800G",
      qty: 1200,
      status: "RUNNING",
      _uiRowStyle: "bg-blue-50",
      _legacyTraceXml: "<trace>bloated-payload-a1</trace>",
    },
  ],
  B2: [
    {
      orderId: "MO-2026-205",
      line: "B2",
      product: "SwitchBoard-X1",
      qty: 450,
      status: "QUEUED",
      _uiRowStyle: "bg-gray-50",
      _legacyTraceXml: "<trace>bloated-payload-b2</trace>",
    },
  ],
  C3: [
    {
      orderId: "MO-2026-309",
      line: "C3",
      product: "RouterCore-Pro",
      qty: 800,
      status: "COMPLETED",
      _uiRowStyle: "bg-green-50",
      _legacyTraceXml: "<trace>bloated-payload-c3</trace>",
    },
  ],
};

const ERP_DATA: Record<string, Array<Record<string, unknown>>> = {
  "OpticalModule-800G": [
    {
      sku: "OpticalModule-800G",
      warehouse: "SZ-WH-01",
      onHand: 3400,
      safetyStock: 1000,
      _erpInternalAuditTrail: "long-unneeded-audit-string-1",
    },
  ],
  "SwitchBoard-X1": [
    {
      sku: "SwitchBoard-X1",
      warehouse: "DG-WH-02",
      onHand: 320,
      safetyStock: 500,
      _erpInternalAuditTrail: "long-unneeded-audit-string-2",
    },
  ],
  "RouterCore-Pro": [
    {
      sku: "RouterCore-Pro",
      warehouse: "SZ-WH-01",
      onHand: 1500,
      safetyStock: 600,
      _erpInternalAuditTrail: "long-unneeded-audit-string-3",
    },
  ],
};

function startMockIntranetServer(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const cookieHeader = req.headers.cookie ?? "";
      const authed = cookieHeader.includes(`${SSO_COOKIE_NAME}=${SSO_COOKIE_SECRET}`);

      if (url.pathname === "/mes/orders") {
        const line = url.searchParams.get("line") ?? "A1";
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1>Intranet MES Portal</h1>
          <pre id="out">loading...</pre>
          <script>
            fetch("/api/mes/orders?line=" + encodeURIComponent(${JSON.stringify(line)}), { credentials: "include" })
              .then(r => r.json())
              .then(d => { document.getElementById("out").textContent = JSON.stringify(d); });
          </script>
        </body></html>`);
        return;
      }

      if (url.pathname === "/erp/stock") {
        const sku = url.searchParams.get("sku") ?? "OpticalModule-800G";
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1>Intranet ERP Inventory</h1>
          <pre id="out">loading...</pre>
          <script>
            fetch("/api/erp/stock?sku=" + encodeURIComponent(${JSON.stringify(sku)}), { credentials: "include" })
              .then(r => r.json())
              .then(d => { document.getElementById("out").textContent = JSON.stringify(d); });
          </script>
        </body></html>`);
        return;
      }

      if (url.pathname === "/api/mes/orders") {
        if (!authed) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "SSO_LOGIN_REQUIRED" }));
          return;
        }
        const line = url.searchParams.get("line") ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, records: MES_DATA[line] ?? [] }));
        return;
      }

      if (url.pathname === "/api/erp/stock") {
        if (!authed) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "SSO_LOGIN_REQUIRED" }));
          return;
        }
        const sku = url.searchParams.get("sku") ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, items: ERP_DATA[sku] ?? [] }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port });
    });
  });
}

function runPythonWithStdin(
  pyCmd: string,
  scriptPath: string,
  stdinJson: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(pyCmd, [scriptPath], { env, stdio: ["pipe", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (code !== 0) reject(new Error(`hub.py exited ${code}: ${stderr || stdout}`));
      else resolve(stdout);
    });
    child.stdin.write(stdinJson);
    child.stdin.end();
  });
}

async function listMcpToolNames(mcpServer: ReturnType<typeof import("../src/mcp.js").createServer>): Promise<string[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "e2e-verifier", version: "1.0.0" });
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  await mcpServer.close();
  return tools.map((t) => t.name).sort();
}

async function run() {
  const [{ localOnly }, { createToolset, recordsAnswer }, { exportSite, setBundledDir }, { saveSession }, { addCookiesToProfile, closeBrowser }, { profileDir }] =
    await Promise.all([
      import("../src/identity.js"),
      import("../src/mcp.js"),
      import("../src/store.js"),
      import("../src/session.js"),
      import("../src/browser.js"),
      import("../src/heal.js"),
    ]);

  setBundledDir(tempSites);

  console.log("1. Checking pure intranet local-only lock...");
  assert.equal(localOnly(), true, "localOnly() must default to true in ToolAnySite");

  const { server: httpServer, port } = await startMockIntranetServer();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log("2. Checking MCP fixed meta-tools baseline & default popup window login...");
    let windowOpenedForUrl = "";
    const simulatedSsoCookies = [
      {
        name: SSO_COOKIE_NAME,
        value: SSO_COOKIE_SECRET,
        domain: "127.0.0.1",
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 3600,
        httpOnly: true,
        secure: false,
      },
    ];

    const toolsetBefore = createToolset({
      run: {
        window: async (site, url) => {
          windowOpenedForUrl = url;
          saveSession(site, { cookies: simulatedSsoCookies, values: {}, source: "window" });
          return { ok: true, cookies: simulatedSsoCookies, renewed: [SSO_COOKIE_NAME] };
        },
      },
    });

    const toolsBefore = await listMcpToolNames(toolsetBefore.server);
    console.log(`   Initial MCP tool count: ${toolsBefore.length} -> [${toolsBefore.join(", ")}]`);

    // Call MCP `login` WITHOUT passing `mode` on an intranet `http://127.0.0.1` URL!
    const loginMesReply = await toolsetBefore.run("login", {
      site: "mes-demo",
      url: `${baseUrl}/mes/orders`,
    });
    const loginMes = recordsAnswer(loginMesReply) as { ok: boolean; source?: string };
    assert.equal(loginMes.ok, true, `MCP login must allow http:// intranet URL and default to window mode: ${JSON.stringify(loginMes)}`);
    assert.equal(loginMes.source, "window", "MCP login must default to window mode");
    assert.equal(windowOpenedForUrl, `${baseUrl}/mes/orders`);

    // Seed unified SSO cookie for `erp-demo` and shared persistent browser profile as well
    saveSession("erp-demo", { cookies: simulatedSsoCookies, values: {}, source: "window" });
    await addCookiesToProfile(simulatedSsoCookies, profileDir());

    console.log("3. Learning intranet Site #1 (mes-demo) & Site #2 (erp-demo) via Playwright over MCP learn_site...");
    const learnToolset = createToolset();
    const learnMes = recordsAnswer(
      await learnToolset.run("learn_site", {
        site: "mes-demo",
        op: "queryOrders",
        trigger: `${baseUrl}/mes/orders?line={line}`,
        args: { line: "A1" },
        args2: { line: "B2" },
        args3: { line: "C3" },
        extract: "records",
        pick: ["orderId", "line", "product", "qty", "status"],
        intent: "Query intranet MES production orders by line",
      }),
    ) as { ok: boolean; signature?: string; error?: string };
    assert.equal(learnMes.ok, true, `learn_site mes-demo failed: ${JSON.stringify(learnMes)}`);
    console.log(`   Learned mes-demo -> ${learnMes.signature}`);

    const learnErp = recordsAnswer(
      await learnToolset.run("learn_site", {
        site: "erp-demo",
        op: "getStock",
        trigger: `${baseUrl}/erp/stock?sku={sku}`,
        args: { sku: "OpticalModule-800G" },
        args2: { sku: "SwitchBoard-X1" },
        args3: { sku: "RouterCore-Pro" },
        extract: "items",
        pick: ["sku", "warehouse", "onHand", "safetyStock"],
        intent: "Query intranet ERP warehouse stock by SKU",
      }),
    ) as { ok: boolean; signature?: string; error?: string };
    assert.equal(learnErp.ok, true, `learn_site erp-demo failed: ${JSON.stringify(learnErp)}`);
    console.log(`   Learned erp-demo -> ${learnErp.signature}`);

    console.log("4. Promoting learned specs & verifying zero plaintext SSO cookie leakage...");
    for (const siteName of ["mes-demo", "erp-demo"]) {
      const exported = exportSite(siteName);
      assert.equal(exported.secrets.length, 0, `Spec for ${siteName} must contain zero live secrets`);
      const outFile = join(tempSites, `${siteName}.json`);
      const jsonText = JSON.stringify(exported.spec, null, 2);
      assert.equal(
        jsonText.includes(SSO_COOKIE_SECRET),
        false,
        `Exported ${siteName}.json must NEVER contain raw SSO cookie value!`,
      );
      writeFileSync(outFile, `${jsonText}\n`, "utf8");
    }

    console.log("5. Verifying MCP anti-bloat invariant (tool count before vs after adding 2 intranet sites)...");
    const toolsetAfter = createToolset();
    const toolsAfter = await listMcpToolNames(toolsetAfter.server);
    assert.deepEqual(
      toolsAfter,
      toolsBefore,
      `MCP tools bloated! Before: ${toolsBefore.join(",")}, After: ${toolsAfter.join(",")}`,
    );
    console.log(`   Verified: MCP tool count remained strictly constant at ${toolsAfter.length} tools!`);

    // Close browser completely before running runtime reads to prove 100% browserless plain-HTTP execution!
    await closeBrowser();

    console.log("6. Executing pure HTTP (maxTier: 1, NO browser) calls & cross-system call_batch...");
    const t0 = performance.now();
    const singleRead = recordsAnswer(
      await toolsetAfter.callOperation(
        { site: "mes-demo", op: "queryOrders", args: { line: "C3" }, view: { fields: ["orderId", "product", "qty"] } },
        { maxTier: 1 },
      ),
    ) as { ok: boolean; tier?: number; data?: Array<Record<string, unknown>> };
    const singleMs = Math.round(performance.now() - t0);
    assert.equal(singleRead.ok, true, `Tier-1 plain HTTP read failed: ${JSON.stringify(singleRead)}`);
    assert.equal(singleRead.tier, 1, "Must execute purely on Tier 1 (Node fetch, no Playwright)");
    assert.deepEqual(singleRead.data, [{ orderId: "MO-2026-309", product: "RouterCore-Pro", qty: 800 }]);
    console.log(`   Tier-1 plain HTTP single read succeeded in ${singleMs}ms:`, JSON.stringify(singleRead.data));

    const tb = performance.now();
    const batchReply = recordsAnswer(
      await toolsetAfter.run("call_batch", {
        concurrency: 2,
        items: [
          { id: "mes", site: "mes-demo", op: "queryOrders", args: { line: "A1" } },
          { id: "erp", site: "erp-demo", op: "getStock", args: { sku: "OpticalModule-800G" } },
        ],
      }),
    ) as { ok: boolean; results: Array<{ id: string; ok: boolean; tier: number; data: unknown }> };
    const batchMs = Math.round(performance.now() - tb);
    assert.equal(batchReply.ok, true, `Cross-system call_batch failed: ${JSON.stringify(batchReply)}`);
    assert.equal(batchReply.results[0]?.tier, 1);
    assert.equal(batchReply.results[1]?.tier, 1);
    console.log(`   Cross-system call_batch (MES + ERP) succeeded in ${batchMs}ms over plain HTTP Tier 1!`);

    console.log("7. Exporting self-contained anysite-connect Skill ZIP (pack-skill) & testing scripts/hub.py runtime...");
    const { packLibrarySkill } = await import("../src/pack-skill.js");
    const outZip = join(tempRoot, "anysite-connect.zip");
    const unpackRoot = join(tempRoot, "unpacked");
    const packed = packLibrarySkill({
      outZip,
      outDir: unpackRoot,
    });
    assert.equal(packed.ok, true);
    assert.equal(packed.skillName, "anysite-connect");
    assert.equal(packed.siteCount, 2);
    assert.equal(existsSync(outZip), true, "Exported Skill ZIP must exist");
    const zipRaw = readFileSync(outZip);
    assert.equal(zipRaw.includes(Buffer.from(SSO_COOKIE_SECRET)), false, "ZIP archive must contain zero plaintext SSO secrets");
    console.log(`   Packed anysite-connect.zip (${packed.zipBytes} bytes, ${packed.siteCount} sites, ${packed.operationCount} ops)`);

    // Simulate pfm_jiuwen `run_skill_script` execution: JSON via stdin + PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS + PFM_SKILL_ARTIFACT_DIR
    const artifactDir = join(tempRoot, "pfm-artifacts");
    mkdirSync(artifactDir, { recursive: true });
    const hubPy = join(unpackRoot, "anysite-connect", "scripts", "hub.py");
    const originAuthEnv = JSON.stringify({
      [baseUrl]: { Cookie: `${SSO_COOKIE_NAME}=${SSO_COOKIE_SECRET}` },
    });

    const pyCmd = process.platform === "win32" ? "python" : "python3";
    const pyEnv = {
      ...process.env,
      PYTHONUTF8: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS: originAuthEnv,
      PFM_SKILL_ARTIFACT_DIR: artifactDir,
    };
    const pyCallStdout = await runPythonWithStdin(
      pyCmd,
      hubPy,
      JSON.stringify({
        action: "call",
        site: "mes-demo",
        op: "queryOrders",
        args: { line: "A1" },
        fields: ["orderId", "product", "qty"],
      }),
      pyEnv,
    );
    const pyCallRes = JSON.parse(pyCallStdout) as { ok: boolean; tableArtifact?: boolean; data?: unknown };
    assert.equal(pyCallRes.ok, true, `Exported Skill scripts/hub.py single call failed: ${pyCallStdout}`);
    assert.equal(pyCallRes.tableArtifact, true, "PFM table artifact result.json must be generated");
    const tableArtifact = JSON.parse(readFileSync(join(artifactDir, "result.json"), "utf8")) as {
      schemaVersion: number;
      kind: string;
      rows: Array<Record<string, unknown>>;
    };
    assert.equal(tableArtifact.schemaVersion, 1);
    assert.equal(tableArtifact.kind, "table");
    assert.deepEqual(tableArtifact.rows, [{ orderId: "MO-2026-101", product: "OpticalModule-800G", qty: 1200 }]);

    const pyBatchStdout = await runPythonWithStdin(
      pyCmd,
      hubPy,
      JSON.stringify({
        action: "batch",
        items: [
          { id: "mes", site: "mes-demo", op: "queryOrders", args: { line: "B2" } },
          { id: "erp", site: "erp-demo", op: "getStock", args: { sku: "SwitchBoard-X1" } },
        ],
      }),
      { ...pyEnv, PFM_SKILL_ARTIFACT_DIR: "" },
    );
    const pyBatchRes = JSON.parse(pyBatchStdout) as { ok: boolean; results: Array<{ id: string; ok: boolean }> };
    assert.equal(pyBatchRes.ok, true, `Exported Skill scripts/hub.py batch call failed: ${pyBatchStdout}`);
    console.log("   Verified exported anysite-connect.zip scripts/hub.py (pfm_jiuwen stdin JSON + origin SSO Cookie + table result.json + batch)!");

    console.log("8. Exporting standalone Production MCP Server (pack-mcp) & verifying stdio JSON-RPC handshake + _pfmAuthContext...");
    // Also check Node MCP `--prod` hides authoring tools (`login` & `learn_site`)
    const prodToolset = createToolset({ prod: true });
    const prodNodeTools = await listMcpToolNames(prodToolset.server);
    assert.equal(prodNodeTools.includes("learn_site"), false, "Node MCP --prod must hide learn_site");
    assert.equal(prodNodeTools.includes("login"), false, "Node MCP --prod must hide browser login");

    const { packProductionMcp } = await import("../src/pack-mcp.js");
    const outMcpZip = join(tempRoot, "anysite-connect-mcp.zip");
    const packedMcp = packProductionMcp({
      outZip: outMcpZip,
      outDir: unpackRoot,
    });
    assert.equal(packedMcp.ok, true);
    assert.equal(packedMcp.mcpServerName, "anysite-connect");
    assert.equal(packedMcp.siteCount, 2);
    const mcpZipRaw = readFileSync(outMcpZip);
    assert.equal(mcpZipRaw.includes(Buffer.from(SSO_COOKIE_SECRET)), false, "MCP ZIP must contain zero plaintext SSO secrets");
    console.log(`   Packed anysite-connect-mcp.zip (${packedMcp.zipBytes} bytes, ${packedMcp.siteCount} sites, ${packedMcp.operationCount} ops)`);

    const mcpServerPy = join(unpackRoot, "anysite-connect-mcp", "server.py");
    const mcpRpcInput =
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "1.0" } },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        // Pass auth ONLY via internal _pfmAuthContext (without PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS env) to prove request-scoped extraction & stripping!
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "call_operation",
            arguments: {
              site: "mes-demo",
              op: "queryOrders",
              args: { line: "A1" },
              fields: ["orderId", "qty"],
              _pfmAuthContext: {
                originHeaders: {
                  [baseUrl]: { Cookie: `${SSO_COOKIE_NAME}=${SSO_COOKIE_SECRET}` },
                },
              },
            },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "call_batch",
            arguments: {
              items: [
                { id: "m1", site: "mes-demo", op: "queryOrders", args: { line: "B2" } },
                { id: "e1", site: "erp-demo", op: "getStock", args: { sku: "OpticalModule-800G" } },
              ],
              _pfmAuthContext: {
                originHeaders: {
                  [baseUrl]: { Cookie: `${SSO_COOKIE_NAME}=${SSO_COOKIE_SECRET}` },
                },
              },
            },
          },
        }),
      ].join("\n") + "\n";

    const mcpStdout = await runPythonWithStdin(
      pyCmd,
      mcpServerPy,
      mcpRpcInput,
      {
        ...process.env,
        PYTHONUTF8: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    );
    const rpcLines = mcpStdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
    assert.equal(rpcLines.length, 4, `Expected 4 JSON-RPC responses (notification produces none), got: ${mcpStdout}`);
    assert.equal((rpcLines[0]?.result?.serverInfo as { name: string })?.name, "anysite-connect");
    const mcpTools = ((rpcLines[1]?.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name).sort();
    assert.deepEqual(mcpTools, ["call_batch", "call_operation", "find_sites", "list_operations", "list_sites"]);
    const mcpCallOut = rpcLines[2]?.result?.structuredContent as { ok: boolean; data: unknown };
    assert.equal(mcpCallOut.ok, true, `Python MCP call_operation failed: ${JSON.stringify(rpcLines[2])}`);
    assert.deepEqual(mcpCallOut.data, [{ orderId: "MO-2026-101", qty: 1200 }]);
    const mcpBatchOut = rpcLines[3]?.result?.structuredContent as { ok: boolean; results: Array<{ ok: boolean }> };
    assert.equal(mcpBatchOut.ok, true, `Python MCP call_batch failed: ${JSON.stringify(rpcLines[3])}`);
    console.log("   Verified standalone anysite-connect-mcp server.py (stdio JSON-RPC + fixed 5 tools + _pfmAuthContext + call_batch)!");

    console.log("\nALL E2E INTRANET CHECKS PASSED!");
  } finally {
    await closeBrowser();
    httpServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

await run();
