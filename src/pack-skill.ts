/**
 * Export all learned site specs into the single unified, layered "anysite-connect"
 * Skill directory and standard POSIX-path `.zip` archive ready to upload directly into
 * `pfm_jiuwen` (Skill Center) or drop into `JiuwenSwarm` (`skills/`).
 *
 * Generated package structure inside `anysite-connect.zip`:
 *   anysite-connect/
 *     ├── SKILL.md                        # Compact O(1) master catalog & invocation rules
 *     ├── references/
 *     │   ├── catalog.json                # Machine-readable site & op index
 *     │   ├── systems/<site>.md           # Per-system progressive reference loaded on demand via read_file
 *     │   └── specs/<site>.json           # Sanitized declarative HTTP recipes (zero plaintext cookies)
 *     └── scripts/
 *         └── hub.py                      # Zero-dependency Python 3 Tier-1 HTTP & batch executor
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { returnedFields } from "./extract.js";
import { safeName } from "./session.js";
import type { Operation, Site } from "./spec.js";
import { exportSite, listSites, siteNotes } from "./store.js";

const HUB_TEMPLATE_PATH = fileURLToPath(new URL("../scripts/hub-template.py", import.meta.url));

export const DEFAULT_CONNECT_SKILL_NAME = "anysite-connect";

export interface PackSkillOptions {
  /** Skill directory & frontmatter name (default: "anysite-connect") */
  name?: string;
  /** Output .zip file path (default: "dist/<name>.zip") */
  outZip?: string;
  /** Optional unpacked output folder path beside or instead of zip */
  outDir?: string;
  /** Subset of sites to pack; default: every installed site */
  sites?: string[];
  /** Keep parameter example values in exported specs (default: true for intranet usability) */
  keepExamples?: boolean;
  /** Allow exporting even when live secret scan flags an item (only when human confirmed public) */
  force?: boolean;
}

export interface PackedSkillSummary {
  ok: true;
  skillName: string;
  zipPath: string;
  unpackedDir?: string;
  siteCount: number;
  operationCount: number;
  sites: Array<{ name: string; baseUrl: string; operations: number }>;
  zipBytes: number;
  warnings: string[];
}

/** Build a standard ZIP buffer with forward-slash POSIX entry paths (compatible with Linux Java ZipInputStream). */
export function buildZipArchive(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const normalizedPath = entry.path.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(normalizedPath, "utf8");
    const raw = entry.data;
    const sum = crc32(raw) >>> 0;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, body);
    centralParts.push(central);
    offset += local.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function formatParamLine(p: Operation["params"][number]): string {
  const constraints: string[] = [];
  if (p.required) constraints.push("必填");
  else constraints.push(p.default !== undefined ? `可选, 默认=${JSON.stringify(p.default)}` : "可选");
  if (p.enum?.length) constraints.push(`枚举: ${p.enum.join(" | ")}`);
  if (p.min !== undefined || p.max !== undefined) constraints.push(`范围: ${p.min ?? ""}..${p.max ?? ""}`);
  if (p.example !== undefined) constraints.push(`示例: ${JSON.stringify(p.example)}`);
  return `- \`${p.name}\` (\`${p.type}\`, ${constraints.join(", ")})${p.description ? `：${p.description}` : ""}`;
}

function renderSystemMarkdown(site: Site, notes?: string): string {
  const lines: string[] = [
    `# 系统手册：\`${site.name}\``,
    "",
    `- **基础地址**：\`${site.baseUrl}\``,
  ];
  if (site.description) lines.push(`- **系统说明**：${site.description}`);
  if (site.aliases?.length) lines.push(`- **别名**：${site.aliases.map((a) => `\`${a}\``).join(", ")}`);
  lines.push("");

  if (notes?.trim()) {
    lines.push("## 站点补充说明", "", notes.trim(), "");
  }

  lines.push("## 可用接口操作（Operations）", "");
  for (const op of site.operations) {
    const returns = returnedFields(op.response);
    const modeTag = op.readOnly ? "READ（只读）" : "WRITE（写操作，需用户明确授权）";
    lines.push(`### \`${op.name}\` — ${modeTag}`);
    if (op.description) lines.push("", op.description);
    lines.push("", `- **底层方法**：\`${op.request.method.toUpperCase()} ${op.request.url}\``);
    if (returns?.length) lines.push(`- **默认返回字段**：${returns.map((f) => `\`${f}\``).join(", ")}`);
    if (op.paging) {
      lines.push(
        `- **分页参数**：\`${op.paging.param}\`${op.paging.next ? `（下一页游标取自响应 \`${op.paging.next}\`）` : "（页码递增）"}`,
      );
    }
    lines.push("", "**入参列表（`args`）：**");
    if (!op.params.length) {
      lines.push("- 无入参（传 `{}`）");
    } else {
      for (const p of op.params) lines.push(formatParamLine(p));
    }

    const sampleArgs = Object.fromEntries(
      op.params.map((p) => [p.name, p.example ?? (p.type === "number" ? 1 : p.type === "boolean" ? true : `<${p.name}>`)]),
    );
    lines.push(
      "",
      "**`run_skill_script` 调用示例：**",
      "```json",
      JSON.stringify(
        {
          script: "scripts/hub.py",
          arguments: {
            action: op.readOnly ? "call" : "call_write",
            site: site.name,
            op: op.name,
            args: sampleArgs,
            ...(returns?.length ? { fields: returns } : {}),
          },
        },
        null,
        2,
      ),
      "```",
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderMasterSkillMd(skillName: string, sites: Site[]): string {
  const siteRows = sites.length
    ? sites
        .map((s) => {
          const readCount = s.operations.filter((o) => o.readOnly).length;
          const writeCount = s.operations.length - readCount;
          const summary = (s.description ?? s.baseUrl).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
          return `| \`${s.name}\` | \`${s.baseUrl}\` | ${readCount} 读${writeCount ? ` / ${writeCount} 写` : ""} | ${summary} | \`references/systems/${s.name}.md\` |`;
        })
        .join("\n")
    : "| *(暂无已收录站点)* | - | 0 | 请先在 ToolAnySite 工程中学习并 promote 站点后重新打包 | - |";

  const siteNamesHint = sites.length ? sites.map((s) => s.name).join("、") : "已接入各内外部 Web 系统";

  return `---
name: ${skillName}
description: AnySite 网站数据连接器（目前已连接网站：${siteNamesHint}）。通过纯 HTTP 秒级直调各内网业务系统与外部网站底层数据接口，支持单站查询与跨网站并发批量取数，无需启动 Playwright 浏览器。凡涉及上述已连接网站的实时数据查询、跨系统信息核对或被其他业务 Skill 联合调用时激活；默认优先以简洁正文或表格卡片呈现结果。
---

# AnySite 网站数据连接器（${skillName}）

## 描述

本 Skill 是由 \`ToolAnySite\` 导出的**分层防膨胀网站数据总连接器**（同时支持企业内网 Web 系统与外部公网网站）。
- **零上下文膨胀**：本页仅保留已连接网站总目录；每个网站的详细接口参数存放在 \`references/systems/<site>.md\` 中，**仅在需要查询对应网站时才通过 \`read_file\` 按需读取该网站的手册**。
- **纯 HTTP 秒级执行 & 自动携带请求级 SSO 登录态**：所有请求统一通过 \`scripts/hub.py\` 发送纯 HTTP 请求（无浏览器开销）。在 \`pfm_jiuwen\` 中自动复用平台注入的请求级域名 SSO Cookie，并支持将列表结果自动输出为前端可翻页表格卡片；在 \`JiuwenSwarm\` 或命令行中同样可直接运行 \`python scripts/hub.py\`。

## 目标

1. 在不启动浏览器的前提下，通过纯 HTTP 毫秒级完成单网站查询或多网站（\`batch\`）并发组合取数。
2. 与上层业务编排 Skill 同回合协同：业务 Skill 负责业务规则判断，\`${skillName}\` 提供确定性的跨网站结构化 JSON 数据。

## 已连接网站总目录

| 网站代号 (\`site\`) | 基础域名 | 接口数 | 简介 | 按需查阅手册 (\`read_file\`) |
| :--- | :--- | :--- | :--- | :--- |
${siteRows}

## 流程

1. **定位系统与查阅签名（渐进式加载）**
   - 若已从上方总目录确认目标系统代号（如 \`<site>\`），直接调用 \`read_file\` 读取 \`references/systems/<site>.md\` 查看该系统的 \`op\` 名称与入参定义；严禁一次性读取所有无关系统的参考文件。
   - 若不确定应该用哪个系统或操作，可调用 \`scripts/hub.py\` 执行检索：
     \`\`\`json
     {"script": "scripts/hub.py", "arguments": {"action": "search", "query": "关键词"}}
     \`\`\`
2. **执行单系统只读查询（\`action: "call"\`）**
   - 调用 \`run_skill_script\`（或在沙箱终端运行 \`python scripts/hub.py\`）：
     \`\`\`json
     {
       "script": "scripts/hub.py",
       "arguments": {
         "action": "call",
         "site": "<site>",
         "op": "<opName>",
         "args": {"param1": "value1"},
         "fields": ["fieldA", "fieldB"]
       }
     }
     \`\`\`
   - 按需传入 \`fields\` 只保留回答问题所需的列，进一步压缩输出体积。
3. **跨多个内网系统并发取数（\`action: "batch"\`）**
   - 当一个问题或上层业务 Skill 需要同时从多个内网系统拿数据比对时，**优先合并为一次 \`batch\` 调用**：
     \`\`\`json
     {
       "script": "scripts/hub.py",
       "arguments": {
         "action": "batch",
         "items": [
           {"id": "step1", "site": "<siteA>", "op": "<op1>", "args": {}},
           {"id": "step2", "site": "<siteB>", "op": "<op2>", "args": {}}
         ]
       }
     }
     \`\`\`
4. **写操作安全红线（\`action: "call_write"\`）**
   - \`action: "call"\` 与 \`"batch"\` 在代码层物理拒绝一切非只读（\`readOnly=false\`）接口。
   - 仅当用户明确要求执行变更、且你在本轮已向用户展示变更目标与参数并获得明确确认后，才允许传入 \`"action": "call_write", "confirmed": true\`。

## 验证

- 检查脚本返回的 \`ok\` 字段：
  - \`ok: true\`：读取 \`data\`（若已自动生成前端分页表格卡片 \`tableArtifact: true\`，正文只需基于返回摘要简洁归纳，无需逐行重复默写整张大表）。
  - \`ok: false\` 且 \`class: "auth"\`：说明当前用户的统一 SSO Cookie 未生效、已过期或目标域名尚未加入平台 \`context-cookie.domains\` 白名单，如实提示用户刷新登录态或检查域名白名单，严禁编造业务数据。
  - \`ok: false\` 且 \`class: "input"\`：对照返回中的 \`expectedParams\` 修正参数名或类型后最多重试 1 次。
`;
}

export function packLibrarySkill(opts: PackSkillOptions = {}): PackedSkillSummary {
  const skillName = safeName(opts.name ?? DEFAULT_CONNECT_SKILL_NAME);
  const allSites = listSites();

  if (!opts.force) {
    if (opts.sites?.length) {
      throw new Error(
        `refusing partial --sites export: ToolAnySite enforces ONE unified connector Skill ("${DEFAULT_CONNECT_SKILL_NAME}") containing ALL learned sites (${allSites.join(", ") || "none"}) to prevent per-site Skill bloat. Run "node dist/cli.js pack-skill" without --sites (pass --force only for isolated debugging).`,
      );
    }
    const matchedSite = allSites.find(
      (s) => skillName === s || skillName === `${s}-skill` || skillName.startsWith(`${s}-`),
    );
    if (skillName !== DEFAULT_CONNECT_SKILL_NAME && matchedSite) {
      throw new Error(
        `refusing per-site Skill name "${skillName}" (matches site "${matchedSite}"): ToolAnySite enforces ONE unified connector Skill ("${DEFAULT_CONNECT_SKILL_NAME}") across all websites, never one Skill per website. Run "node dist/cli.js pack-skill" without --name so all sites in sites/*.json merge into dist/${DEFAULT_CONNECT_SKILL_NAME}.zip.`,
      );
    }
  }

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
  const zipEntries: Array<{ path: string; data: Buffer }> = [];
  const addText = (relPath: string, content: string) => {
    zipEntries.push({
      path: `${skillName}/${relPath.replace(/^\/+/, "")}`,
      data: Buffer.from(content, "utf8"),
    });
  };

  addText("SKILL.md", renderMasterSkillMd(skillName, exportedSites));

  const catalogJson = {
    schemaVersion: 1,
    skillName,
    generatedAt: new Date().toISOString(),
    siteCount: exportedSites.length,
    sites: exportedSites.map((s) => ({
      name: s.name,
      baseUrl: s.baseUrl,
      description: s.description,
      referenceDoc: `references/systems/${s.name}.md`,
      specFile: `references/specs/${s.name}.json`,
      operations: s.operations.map((o) => ({
        name: o.name,
        readOnly: o.readOnly,
        description: o.description,
        params: o.params.map((p) => ({ name: p.name, type: p.type, required: p.required })),
        returns: returnedFields(o.response) ?? [],
      })),
    })),
  };
  addText("references/catalog.json", `${JSON.stringify(catalogJson, null, 2)}\n`);

  for (const site of exportedSites) {
    const notes = siteNotes(site.name);
    addText(`references/systems/${site.name}.md`, renderSystemMarkdown(site, notes));
    addText(`references/specs/${site.name}.json`, `${JSON.stringify(site, null, 2)}\n`);
  }

  addText("scripts/hub.py", hubScript);

  let unpackedDir: string | undefined;
  if (opts.outDir) {
    unpackedDir = resolve(opts.outDir, skillName);
    rmSync(unpackedDir, { recursive: true, force: true });
    for (const entry of zipEntries) {
      const subRel = entry.path.slice(`${skillName}/`.length);
      const dest = join(unpackedDir, ...subRel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data);
    }
  }

  const zipPath = resolve(opts.outZip ?? join("dist", `${skillName}.zip`));
  mkdirSync(dirname(zipPath), { recursive: true });
  const zipBuffer = buildZipArchive(zipEntries);
  writeFileSync(zipPath, zipBuffer);

  const operationCount = exportedSites.reduce((acc, s) => acc + s.operations.length, 0);
  return {
    ok: true,
    skillName,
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
