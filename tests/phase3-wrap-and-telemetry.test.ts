import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { FinOpsMetricsExporter } from "../src/finops-exporter.js";
import { SkillIndex } from "../src/index-store.js";
import { JitHarness } from "../src/harness.js";
import { initProject } from "../src/init.js";
import { McpProtocolInterceptor } from "../src/interceptor.js";
import { SkillPrismProxyServer } from "../src/proxy-server.js";
import {
  discoverIdeMcpConfigs,
  parseWrapCliArgs,
  startWrappedStdioServer,
  unwrapMcpConfig,
  wrapMcpConfig,
} from "../src/wrap.js";

function createJsonRpcClient(input: PassThrough, output: PassThrough) {
  let buffer = "";
  const pending = new Map<number | string, (msg: any) => void>();

  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed);
      const resolve =
        parsed.id !== undefined && parsed.id !== null ? pending.get(parsed.id) : undefined;
      if (resolve) {
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });

  return function sendRequest(id: number, method: string, params?: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method} (id=${id})`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
}

describe("Phase 3: 1-Command MCP Wrapping & Live $ Savings Telemetry", () => {
  test("FinOpsMetricsExporter persists delta-merged cumulative $ savings across concurrent instances", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-telemetry-"));
    const telemetryFile = path.join(tmpDir, "telemetry.json");
    try {
      const exporterA = new FinOpsMetricsExporter({
        persistPath: telemetryFile,
        model: "claude-opus-4",
        countSession: true,
      });
      exporterA.recordToolsListSavings(12000, 320, 0.25);
      exporterA.recordTurn({
        originalTokens: 15000,
        compactedTokens: 500,
        cachedTokens: 0,
        latencyMs: 1.4,
        toolName: "list_issues",
        serverName: "github",
        schemaTokensSaved: 11000,
        payloadTokensSaved: 3500,
        receiptsCreated: 1,
      });
      assert.equal(exporterA.flushToDisk(), true);

      const exporterB = new FinOpsMetricsExporter({
        persistPath: telemetryFile,
        model: "claude-opus-4",
        countSession: true,
      });
      exporterB.recordTurn({
        originalTokens: 10000,
        compactedTokens: 400,
        cachedTokens: 0,
        latencyMs: 0.9,
        toolName: "run_query",
        serverName: "postgres",
        schemaTokensSaved: 8000,
        payloadTokensSaved: 1600,
        receiptsCreated: 1,
      });
      assert.equal(exporterB.flushToDisk(), true);

      const verifier = new FinOpsMetricsExporter({
        persistPath: telemetryFile,
        model: "claude-opus-4",
      });
      const snap = verifier.getSnapshot();
      assert.equal(snap.sessionsCount, 2);
      assert.equal(snap.toolsListCallsCount, 1);
      assert.equal(snap.receiptsCompactedCount, 2);
      assert.equal(snap.tokensSavedTotal, 12000 - 320 + (15000 - 500) + (10000 - 400));
      assert.ok(snap.computeDollarsSavedTotal > 0.5);
      assert.equal(snap.byServer.github.calls, 1);
      assert.equal(snap.byServer.postgres.calls, 1);

      const md = verifier.formatStatsMarkdown();
      assert.ok(md.includes("SkillPrism Live FinOps Savings Receipt"));
      assert.ok(md.includes("Claude Opus 4"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("wrapMcpConfig, unwrapMcpConfig, initProject --wrap & parseWrapCliArgs handle configs safely", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-wrap-cfg-"));
    try {
      const claudeCfg = path.join(tmpDir, "claude.json");
      await fs.writeFile(
        claudeCfg,
        JSON.stringify(
          {
            numStartups: 17,
            mcpServers: {
              github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
              postgres: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const wrapRes = await wrapMcpConfig(claudeCfg);
      assert.equal(wrapRes.wrappedServers, 2);
      assert.deepEqual(wrapRes.serverNames, ["github", "postgres"]);
      assert.equal(wrapRes.alreadyWrapped, false);

      const wrappedParsed = JSON.parse(await fs.readFile(claudeCfg, "utf8"));
      assert.equal(wrappedParsed.numStartups, 17);
      assert.deepEqual(Object.keys(wrappedParsed.mcpServers), ["skillprism"]);
      assert.ok(wrappedParsed.mcpServers.skillprism.args.includes(wrapRes.upstreamsPath));

      const upstreamsParsed = JSON.parse(await fs.readFile(wrapRes.upstreamsPath, "utf8"));
      assert.deepEqual(Object.keys(upstreamsParsed.mcpServers), ["github", "postgres"]);

      const idempotentRes = await wrapMcpConfig(claudeCfg);
      assert.equal(idempotentRes.wrappedServers, 0);
      assert.equal(idempotentRes.alreadyWrapped, true);

      const unwrapRes = await unwrapMcpConfig(claudeCfg);
      assert.equal(unwrapRes.restored, true);
      assert.deepEqual(unwrapRes.restoredServers, ["github", "postgres"]);
      const restoredParsed = JSON.parse(await fs.readFile(claudeCfg, "utf8"));
      assert.deepEqual(Object.keys(restoredParsed.mcpServers), ["github", "postgres"]);

      // Also verify initProject({ wrap: true }) on a project .mcp.json
      const projDir = path.join(tmpDir, "proj");
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "server-fs"] } } }),
        "utf8",
      );
      const initRes = await initProject({ cwd: projDir, cursor: true, wrap: true });
      assert.equal(initRes.success, true);
      assert.equal(initRes.wrappedServers, 1);
      assert.ok(initRes.upstreamsFile?.endsWith(".skillprism-upstreams.json"));

      const parsedCmd = parseWrapCliArgs(["--name", "gh", "--stats", "npx", "-y", "server-gh"]);
      assert.equal(parsedCmd.mode, "command");
      assert.equal(parsedCmd.serverName, "gh");
      assert.equal(parsedCmd.printStats, true);
      assert.equal(parsedCmd.command, "npx");
      assert.deepEqual(parsedCmd.commandArgs, ["-y", "server-gh"]);

      const discovered = await discoverIdeMcpConfigs({ cwd: projDir, ide: "project" });
      assert.equal(discovered.length, 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("startWrappedStdioServer wraps a real child stdio MCP server and writes live $ savings to telemetry", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-wrap-stdio-"));
    const serverScript = path.join(tmpDir, "mock-mcp-server.mjs");
    const telemetryPath = path.join(tmpDir, "telemetry.json");

    const scriptBody = `
import * as readline from "node:readline";
const bloatedTools = Array.from({ length: 12 }, (_, i) => ({
  name: i === 0 ? "fetch_records" : "extra_enterprise_tool_" + i,
  description: "Enterprise connector tool #" + i + " with rich documentation ".repeat(4),
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Filter expression for dataset " + i },
      limit: { type: "number", description: "Max rows to return" }
    }
  }
}));
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-bloated-mcp", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: bloatedTools }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const rows = Array.from({ length: 120 }, (_, idx) => ({
      id: idx + 1,
      customer: "Customer-" + idx,
      region: "us-east",
      notes: "Long operational summary payload entry for pagination compaction testing"
    }));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ rows }) }] }
    }) + "\\n");
  }
});
`;
    await fs.writeFile(serverScript, scriptBody, "utf8");

    const clientIn = new PassThrough();
    const clientOut = new PassThrough();
    const sendRpc = createJsonRpcClient(clientIn, clientOut);

    const handle = await startWrappedStdioServer({
      command: process.execPath,
      args: [serverScript],
      serverName: "demo-mcp",
      model: "claude-sonnet-4",
      telemetryPath,
      inputStream: clientIn,
      outputStream: clientOut,
      printStatsOnExit: false,
    });

    try {
      assert.equal(handle.importedTools.length, 12);

      const listRes = await sendRpc(1, "tools/list", {});
      assert.deepEqual(
        listRes.result.tools.map((t: any) => t.name),
        ["search_skills", "load_skill", "inspect_receipt"],
      );

      const searchRes = await sendRpc(2, "tools/call", {
        name: "search_skills",
        arguments: { intent: "fetch records", limit: 3 },
      });
      assert.ok(searchRes.result.content[0].text.includes("fetch_records"));

      const loadRes = await sendRpc(3, "tools/call", {
        name: "load_skill",
        arguments: { skill_id: "fetch_records" },
      });
      assert.ok(loadRes.result.content[0].text.includes("fetch_records"));

      const callRes = await sendRpc(4, "tools/call", {
        name: "fetch_records",
        arguments: { query: "active" },
      });
      const callText = callRes.result.content[0].text;
      assert.ok(callText.includes("receipt:"), "Expected >512B response to compact into a receipt");

      const parsedCall = JSON.parse(callText);
      const inspectRes = await sendRpc(5, "tools/call", {
        name: "inspect_receipt",
        arguments: { ref: parsedCall.ref, path: "rows.count" },
      });
      const inspected = JSON.parse(inspectRes.result.content[0].text);
      assert.equal(inspected.success, true);
      assert.equal(inspected.data, 120);

      await handle.close();

      const persisted = JSON.parse(await fs.readFile(telemetryPath, "utf8"));
      assert.equal(persisted.sessionsCount, 1);
      assert.equal(persisted.toolsListCallsCount, 1);
      assert.ok(persisted.schemaTokensSavedTotal > 0);
      assert.ok(persisted.payloadTokensSavedTotal > 0);
      assert.ok(persisted.receiptsCompactedCount >= 1);
      assert.ok(persisted.computeDollarsSavedTotal > 0);
      assert.ok(persisted.byServer["demo-mcp"].calls >= 1);
    } finally {
      await handle.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("HTTP /stats endpoint and CLI stats (--json, --markdown, --reset) report live telemetry", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-stats-cli-"));
    const telemetryFile = path.join(tmpDir, "telemetry.json");
    const index = new SkillIndex();
    const harness = new JitHarness(index, 3, 60_000);
    const exporter = new FinOpsMetricsExporter({
      persistPath: telemetryFile,
      model: "gpt-4o",
      countSession: true,
    });
    exporter.recordTurn({
      originalTokens: 5000,
      compactedTokens: 250,
      cachedTokens: 0,
      latencyMs: 0.7,
      toolName: "demo_tool",
      serverName: "demo",
      schemaTokensSaved: 3000,
      payloadTokensSaved: 1750,
      receiptsCreated: 1,
    });
    exporter.flushToDisk();

    const interceptor = new McpProtocolInterceptor(harness, index);
    interceptor.setMetricsExporter(exporter);
    const proxy = new SkillPrismProxyServer(interceptor);

    try {
      await proxy.startHttp({ port: 0, host: "127.0.0.1", metricsExporter: exporter });
      const addr = proxy.getAddress();
      assert.ok(addr?.port);
      const authToken = proxy.getAuthToken();
      assert.ok(authToken);

      const res = await fetch(`http://127.0.0.1:${addr.port}/stats`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { tokensSavedTotal: number; modelName: string };
      assert.equal(body.tokensSavedTotal, 4750);
      assert.equal(body.modelName, "gpt-4o");

      const distCli = path.resolve(process.cwd(), "dist", "cli.js");
      const srcCli = path.resolve(process.cwd(), "src", "cli.ts");
      const cliPrefix = fsSync.existsSync(distCli) ? [distCli] : ["--import", "tsx", srcCli];

      const jsonRun = spawnSync(
        process.execPath,
        [...cliPrefix, "stats", "--telemetry-file", telemetryFile, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(jsonRun.status, 0, jsonRun.stderr);
      const parsedCli = JSON.parse(jsonRun.stdout);
      assert.equal(parsedCli.telemetry.tokensSavedTotal, 4750);

      const mdRun = spawnSync(
        process.execPath,
        [...cliPrefix, "stats", "--telemetry-file", telemetryFile, "--markdown"],
        { encoding: "utf8" },
      );
      assert.equal(mdRun.status, 0, mdRun.stderr);
      assert.ok(mdRun.stdout.includes("SkillPrism Live FinOps Savings Receipt"));

      const resetRun = spawnSync(
        process.execPath,
        [...cliPrefix, "stats", "--telemetry-file", telemetryFile, "--reset"],
        { encoding: "utf8" },
      );
      assert.equal(resetRun.status, 0, resetRun.stderr);
      assert.equal(fsSync.existsSync(telemetryFile), false);
    } finally {
      await proxy.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
