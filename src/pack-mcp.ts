/**
 * Export all learned site specs into a zero-dependency, browserless standalone Production MCP Server
 * package (`dist/anysite-connect-mcp.zip` and optional `dist/unpacked/anysite-connect-mcp/`).
 *
 * Package layout inside `anysite-connect-mcp.zip`:
 *   anysite-connect-mcp/
 *     ├── server.py           # Zero-dependency Python 3 MCP Server (stdio + Streamable HTTP /mcp + REST /v1/*)
 *     ├── hub.py              # Shared Tier-1 HTTP & concurrent batch execution kernel
 *     ├── catalog.json        # Machine-readable connected site & op index
 *     ├── specs/<site>.json   # Secret-scanned HTTP recipes (zero plaintext cookies)
 *     ├── notes/<site>.md     # Optional per-site notes
 *     ├── .mcp.json           # Relative-path MCP configuration template
 *     └── README.md           # Chinese deployment guide (pfm_jiuwen, JiuwenSwarm, Claude, Cursor)
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { returnedFields } from "./extract.js";
import { buildZipArchive, DEFAULT_CONNECT_SKILL_NAME } from "./pack-skill.js";
import { safeName } from "./session.js";
import type { Site } from "./spec.js";
import { exportSite, listSites, siteNotes } from "./store.js";

const HUB_TEMPLATE_PATH = fileURLToPath(new URL("../scripts/hub-template.py", import.meta.url));
const MCP_TEMPLATE_PATH = fileURLToPath(new URL("../scripts/mcp-server-template.py", import.meta.url));

export const DEFAULT_CONNECT_MCP_NAME = DEFAULT_CONNECT_SKILL_NAME; // "anysite-connect"
export const DEFAULT_CONNECT_MCP_PACKAGE_DIR = "anysite-connect-mcp";

export interface PackMcpOptions {
  /** Logical MCP server name (default: "anysite-connect") */
  name?: string;
  /** Output .zip file path (default: "dist/anysite-connect-mcp.zip") */
  outZip?: string;
  /** Optional unpacked parent folder (writes <outDir>/anysite-connect-mcp/) */
  outDir?: string;
  /** Subset of sites (blocked unless force=true to prevent per-site MCP bloat) */
  sites?: string[];
  /** Keep parameter example values in exported specs (default: true) */
  keepExamples?: boolean;
  /** Allow overriding single-connector guardrails or public literal warnings */
  force?: boolean;
}

export interface PackedMcpSummary {
  ok: true;
  mcpServerName: string;
  packageDirName: string;
  zipPath: string;
  unpackedDir?: string;
  siteCount: number;
  operationCount: number;
  sites: Array<{ name: string; baseUrl: string; operations: number }>;
  zipBytes: number;
  warnings: string[];
}

function renderMcpReadme(mcpName: string, pkgDir: string, sites: Site[]): string {
  const siteRows = sites.length
    ? sites
        .map((s) => {
          const reads = s.operations.filter((o) => o.readOnly).length;
          const writes = s.operations.length - reads;
          const desc = (s.description ?? s.baseUrl).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
          return `| \`${s.name}\` | \`${s.baseUrl}\` | ${reads} 读${writes ? ` / ${writes} 写` : ""} | ${desc} |`;
        })
        .join("\n")
    : "| *(暂无站点)* | - | 0 | 请在 ToolAnySite 中学习并 promote 站点后重新运行 pack-mcp |";

  return `# AnySite 网站数据连接器 MCP Server（\`${mcpName}\`）

本包由 \`ToolAnySite\`（\`node dist/cli.js pack-mcp\`）自动生成，是一个**零第三方依赖、零浏览器（无 Playwright）**的生产级只读网站数据连接器 MCP Server，只需本机或容器具备 **Python 3.9+** 即可直接运行（无需 \`pip install\` 或 \`npm install\`）。

## 已连接网站总览

| 网站代号 (\`site\`) | 基础地址 | 接口数 | 说明 |
| :--- | :--- | :--- | :--- |
${siteRows}

## 固定防膨胀元工具列表（恒定 O(1)）

无论包内收录 2 个还是 200 个网站，对外仅暴露以下 5 个只读元工具（物理隔离 \`learn_site\` 浏览器扒站，确保生产稳定）：
- \`list_sites\`：列出当前已接入的全部网站与接口数
- \`find_sites\`：按关键词、任务描述或域名检索匹配的网站操作
- \`list_operations\`：查看指定网站的入参 JSON Schema 与返回字段
- \`call_operation\`：纯 HTTP 毫秒级直调单个网站的只读接口（支持 \`fields\` 裁剪）
- \`call_batch\`：多线程并发批量调用多个网站的只读接口（跨系统同回合取数）

*(如需开启受控写操作，启动时显式附加 \`--allow-writes\` 参数。)*

## 启动与挂载方式

### 方式 1：标准 \`stdio\` MCP（适用于 \`pfm_jiuwen\` 托管 Python MCP / \`JiuwenSwarm\` / Claude / Cursor）

\`\`\`json
{
  "mcpServers": {
    "${mcpName}": {
      "command": "python",
      "args": ["<解压目录绝对或相对路径>/${pkgDir}/server.py"]
    }
  }
}
\`\`\`

- **在 \`pfm_jiuwen\` 中**：平台托管 Python \`stdio\` MCP 会按 \`context-cookie.domains\` 白名单自动为 \`urllib\` 注入当前请求用户的统一 SSO Cookie，并在工具调用层自动支持 \`_pfmAuthContext\` 安全剥离透传。
- **在本地 \`JiuwenSwarm\` / IDE 中**：如需访问需鉴权的内网网站，可通过环境变量 \`ANYSITE_COOKIE\` 或 \`ANYSITE_ORIGIN_HEADERS='{"http://mes.intra.local":{"Cookie":"..."}}'\` 注入会话。

### 方式 2：Streamable HTTP MCP + REST 服务（适用于远程网关 / 容器部署 / Dify / n8n）

\`\`\`bash
python server.py --http --host 127.0.0.1 --port 8787
\`\`\`

启动后同时暴露：
- **Streamable HTTP MCP 端点**：\`POST http://127.0.0.1:8787/mcp\`
- **健康检查**：\`GET http://127.0.0.1:8787/v1/health\`
- **直接 REST 调用**：\`POST http://127.0.0.1:8787/v1/call/<site>/<op>\` 与 \`POST http://127.0.0.1:8787/v1/batch\`
`;
}

export function packProductionMcp(opts: PackMcpOptions = {}): PackedMcpSummary {
  const mcpServerName = safeName(opts.name ?? DEFAULT_CONNECT_MCP_NAME);
  const allSites = listSites();

  if (!opts.force) {
    if (opts.sites?.length) {
      throw new Error(
        `refusing partial --sites export: ToolAnySite enforces ONE unified production MCP ("${DEFAULT_CONNECT_MCP_NAME}") containing ALL learned sites (${allSites.join(", ") || "none"}) to prevent MCP server sprawl. Run "node dist/cli.js pack-mcp" without --sites (pass --force only for isolated debugging).`,
      );
    }
    const matchedSite = allSites.find(
      (s) => mcpServerName === s || mcpServerName === `${s}-mcp` || mcpServerName.startsWith(`${s}-`),
    );
    if (mcpServerName !== DEFAULT_CONNECT_MCP_NAME && matchedSite) {
      throw new Error(
        `refusing per-site MCP name "${mcpServerName}" (matches site "${matchedSite}"): ToolAnySite enforces ONE unified production MCP ("${DEFAULT_CONNECT_MCP_NAME}") across all websites, never one MCP per website. Run "node dist/cli.js pack-mcp" without --name.`,
      );
    }
  }

  const packageDirName =
    mcpServerName === DEFAULT_CONNECT_MCP_NAME ? DEFAULT_CONNECT_MCP_PACKAGE_DIR : `${mcpServerName}-mcp`;
  const requestedSites = opts.sites?.length ? opts.sites.map(safeName) : allSites;
  const keepExamples = opts.keepExamples !== false;

  const exportedSites: Site[] = [];
  const warnings: string[] = [];

  for (const sname of requestedSites) {
    const exp = exportSite(sname, { keepExamples });
    if (exp.secrets.length && !opts.force) {
      throw new Error(
        `refusing to pack "${sname}": ${exp.secrets.length} live credential(s) detected in spec (${exp.secrets.join("; ")})`,
      );
    }
    for (const w of exp.warnings) warnings.push(`${sname}: ${w}`);
    exportedSites.push(exp.spec);
  }

  const hubScript = readFileSync(HUB_TEMPLATE_PATH, "utf8");
  const serverScript = readFileSync(MCP_TEMPLATE_PATH, "utf8");

  const zipEntries: Array<{ path: string; data: Buffer }> = [];
  const addText = (relPath: string, content: string) => {
    zipEntries.push({
      path: `${packageDirName}/${relPath.replace(/^\/+/, "")}`,
      data: Buffer.from(content, "utf8"),
    });
  };

  addText("server.py", serverScript);
  addText("hub.py", hubScript);

  const catalogJson = {
    schemaVersion: 1,
    mcpServerName,
    generatedAt: new Date().toISOString(),
    siteCount: exportedSites.length,
    sites: exportedSites.map((s) => ({
      name: s.name,
      baseUrl: s.baseUrl,
      description: s.description,
      specFile: `specs/${s.name}.json`,
      operations: s.operations.map((o) => ({
        name: o.name,
        readOnly: o.readOnly,
        description: o.description,
        params: o.params.map((p) => ({ name: p.name, type: p.type, required: p.required })),
        returns: returnedFields(o.response) ?? [],
      })),
    })),
  };
  addText("catalog.json", `${JSON.stringify(catalogJson, null, 2)}\n`);

  for (const site of exportedSites) {
    addText(`specs/${site.name}.json`, `${JSON.stringify(site, null, 2)}\n`);
    const notes = siteNotes(site.name);
    if (notes?.trim()) {
      addText(`notes/${site.name}.md`, `${notes.trim()}\n`);
    }
  }

  const mcpJsonTemplate = {
    mcpServers: {
      [mcpServerName]: {
        command: "python",
        args: ["server.py"],
      },
    },
  };
  addText(".mcp.json", `${JSON.stringify(mcpJsonTemplate, null, 2)}\n`);
  addText("README.md", renderMcpReadme(mcpServerName, packageDirName, exportedSites));

  let unpackedDir: string | undefined;
  if (opts.outDir) {
    unpackedDir = resolve(opts.outDir, packageDirName);
    rmSync(unpackedDir, { recursive: true, force: true });
    for (const entry of zipEntries) {
      const subRel = entry.path.slice(`${packageDirName}/`.length);
      const dest = join(unpackedDir, ...subRel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data);
    }
  }

  const zipPath = resolve(opts.outZip ?? join("dist", `${packageDirName}.zip`));
  mkdirSync(dirname(zipPath), { recursive: true });
  const zipBuffer = buildZipArchive(zipEntries);
  writeFileSync(zipPath, zipBuffer);

  const operationCount = exportedSites.reduce((acc, s) => acc + s.operations.length, 0);
  return {
    ok: true,
    mcpServerName,
    packageDirName,
    zipPath,
    ...(unpackedDir ? { unpackedDir } : {}),
    siteCount: exportedSites.length,
    operationCount,
    sites: exportedSites.map((s) => ({
      name: s.name,
      baseUrl: s.baseUrl,
      operations: s.operations.length,
    })),
    zipBytes: zipBuffer.length,
    warnings,
  };
}
