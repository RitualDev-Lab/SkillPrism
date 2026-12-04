import { BenchmarkEngine } from "./benchmark.js";
import { DevShelfSync } from "./devshelf-sync.js";
import { JitHarness } from "./harness.js";
import { SkillIndex } from "./index-store.js";
import { initProject } from "./init.js";
import { McpProtocolInterceptor } from "./interceptor.js";
import { SkillPrismProxyServer } from "./proxy-server.js";
import type { SkillDefinition } from "./types.js";
import { SKILLPRISM_VERSION } from "./version.js";

const sampleSkills: SkillDefinition[] = [
  {
    id: "postgres_query",
    name: "PostgreSQL Query Exec",
    summary: "Executes parameterized read queries against production PostgreSQL clusters",
    description:
      "Performs read-only SQL queries with built-in connection pooling and PII redaction.",
    category: "database",
    tags: ["sql", "postgres", "db", "database", "query"],
    permissions: ["db:read"],
    parameters: [
      { name: "sql", type: "string", description: "The SQL statement", required: true },
      { name: "params", type: "array", description: "Query bind variables" },
    ],
  },
  {
    id: "aws_s3_upload",
    name: "AWS S3 File Upload",
    summary: "Uploads binary files and objects directly to S3 buckets",
    description: "Streams local files or raw buffers to Amazon S3 with SSE-S3 encryption.",
    category: "cloud",
    tags: ["aws", "s3", "storage", "cloud", "upload", "bucket"],
    permissions: ["s3:put"],
    parameters: [
      { name: "bucket", type: "string", description: "Target S3 bucket name", required: true },
      { name: "key", type: "string", description: "Object destination key", required: true },
      { name: "filePath", type: "string", description: "Source local file path", required: true },
    ],
  },
  {
    id: "kubernetes_inspect_pods",
    name: "Kubernetes Pods Inspector",
    summary: "Lists running pods, status, and restarts across Kubernetes namespaces",
    description: "Connects to active kubeconfig and returns pods with health status.",
    category: "devops",
    tags: ["k8s", "kubernetes", "devops", "pods", "containers"],
    permissions: ["k8s:read"],
    parameters: [
      { name: "namespace", type: "string", description: "K8s namespace (default: default)" },
      { name: "limit", type: "number", description: "Max pods to return" },
    ],
  },
  {
    id: "stripe_charge_customer",
    name: "Stripe Payment Processor",
    summary: "Creates payment intents and charges customers via Stripe API",
    description: "Generates idempotent payment intents and processes customer credit cards.",
    category: "api",
    tags: ["stripe", "payment", "billing", "credit-card", "charge"],
    permissions: ["stripe:write"],
    parameters: [
      { name: "amount", type: "number", description: "Amount in cents", required: true },
      { name: "currency", type: "string", description: "3-letter currency code", required: true },
      { name: "customerId", type: "string", description: "Stripe customer ID", required: true },
    ],
  },
];

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || "help";

  const index = new SkillIndex();
  index.registerBatch(sampleSkills);

  // Auto-hydrate persisted catalog from SQLite (~/.skillprism/index.sqlite) and local JSON
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { SkillPrismSqliteStore } = await import("./sqlite-store.js");
  const sqliteStore = new SkillPrismSqliteStore();

  if (sqliteStore.isAvailable()) {
    const sqliteSkills = sqliteStore.loadSkills();
    if (sqliteSkills.length > 0) {
      index.registerBatch(sqliteSkills);
      if (command !== "proxy") {
        console.log(
          `🗄️ Loaded ${sqliteSkills.length} tools from SQLite (${sqliteStore.getDbPath()})`,
        );
      }
    }
  }

  const CATALOG_FILE = path.resolve(process.cwd(), ".skillprism.json");
  try {
    const rawSaved = await fs.readFile(CATALOG_FILE, "utf8");
    const count = index.importFromJson(rawSaved);
    if (count > 0 && command !== "proxy") {
      console.log(`📁 Loaded ${count} custom tools from .skillprism.json`);
    }
  } catch {
    // No existing catalog file
  }

  if (command === "init") {
    const isCursor =
      args.includes("--cursor") || (!args.includes("--claude") && !args.includes("--all"));
    const isClaude = args.includes("--claude") || args.includes("--all");
    const isAll = args.includes("--all");
    const isForce = args.includes("--force") || args.includes("--overwrite");

    console.log("\n⚡ Initializing SkillPrism in current project (safe non-destructive mode)...\n");

    const result = await initProject({
      cwd: process.cwd(),
      cursor: isCursor,
      claude: isClaude,
      all: isAll,
      force: isForce,
    });

    for (const backup of result.backupsCreated) {
      console.log(`📦 Created backup of existing configuration at ${backup}`);
    }

    for (const file of result.filesModified) {
      console.log(`✅ Safely updated ${file} (managed section preserved)`);
    }

    for (const warning of result.warnings) {
      console.warn(`⚠️ Warning: ${warning}`);
    }

    if (result.errors.length > 0) {
      for (const err of result.errors) {
        console.error(`❌ Error: ${err}`);
      }
      process.exit(1);
    }

    console.log(
      "\n🎉 SkillPrism integration complete! Start your agent to enjoy 97%+ context savings.\n",
    );
  } else if (command === "search") {
    const query = args.slice(1).join(" ");
    if (!query) {
      console.error("Usage: skillprism search <query>");
      process.exit(1);
    }
    console.log(`\n🔍 Searching Out-of-Context Catalog for: "${query}"...\n`);
    const results = index.search(query, 3);
    for (const r of results) {
      console.log(`✨ [Score: ${r.score}] ${r.skill.name} (${r.skill.id})`);
      console.log(`   Summary: ${r.skill.summary}`);
      console.log(`   Tokens: ~${r.skill.tokenCostEstimate} tokens saved from zero-state\n`);
    }
  } else if (command === "add") {
    const targetUrl = args[1];
    if (!targetUrl) {
      console.error("Usage: skillprism add <mcp-url-or-endpoint>");
      process.exit(1);
    }
    console.log(`\n🔌 Querying remote MCP endpoint: ${targetUrl}...`);
    try {
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const data: any = await response.json();
      const tools = data?.result?.tools || [];
      if (!Array.isArray(tools) || tools.length === 0) {
        console.log("⚠️ No tools returned from endpoint or endpoint is not a JSON-RPC MCP server.");
      } else {
        const imported = index.importFromMcp(tools);
        await fs.writeFile(CATALOG_FILE, index.exportToJson(), "utf8");
        if (sqliteStore.isAvailable()) {
          sqliteStore.saveSkillsBatch(Array.from((index as any).skills.values()));
        }
        console.log(
          `✅ Successfully imported ${imported} tools and saved to SQLite & .skillprism.json!`,
        );
      }
    } catch (err: any) {
      console.error(`❌ Failed to connect to MCP server: ${err.message}`);
    }
  } else if (command === "import") {
    const filePath = args[1];
    if (!filePath) {
      console.error("Usage: skillprism import <openapi-or-catalog.json>");
      process.exit(1);
    }
    try {
      const resolved = path.resolve(process.cwd(), filePath);
      const content = await fs.readFile(resolved, "utf8");
      const parsed = JSON.parse(content);

      let imported = 0;
      if (parsed.paths) {
        // OpenAPI specification
        imported = index.importFromOpenApi(parsed);
        console.log(`✅ Converted and indexed ${imported} endpoints from OpenAPI spec!`);
      } else {
        // SkillPrism or MCP catalog
        imported = index.importFromJson(content);
        console.log(`✅ Imported ${imported} tool definitions into catalog!`);
      }
      await fs.writeFile(CATALOG_FILE, index.exportToJson(), "utf8");
      if (sqliteStore.isAvailable()) {
        sqliteStore.saveSkillsBatch(Array.from((index as any).skills.values()));
      }
      console.log("💾 Saved updated catalog to SQLite and .skillprism.json");
    } catch (err: any) {
      console.error(`❌ Failed to import file: ${err.message}`);
    }
  } else if (command === "benchmark") {
    console.log("\n⚡ Running SkillPrism Token Optimization & Latency Benchmark...\n");
    // Generate representative enterprise-scale catalog for reproducible benchmarking
    const fullBenchmarkCatalog: SkillDefinition[] = [...sampleSkills];
    const categories = ["database", "cloud", "devops", "api", "security", "analytics", "ai"];
    for (let i = 5; i <= 100; i++) {
      const cat = categories[i % categories.length] as any;
      fullBenchmarkCatalog.push({
        id: `tool_${i}`,
        name: `Enterprise Service Tool ${i}`,
        summary: `Performs automated enterprise operations on subsystem ${i} with strict validation and metrics`,
        description: `Enterprise grade tool ${i} connecting to corporate API endpoints with OAuth2 authentication and payload validation`,
        category: cat,
        tags: [cat, `service_${i}`, "enterprise", "integration"],
        permissions: [`${cat}:exec`],
        parameters: [
          {
            name: "targetId",
            type: "string",
            description: "Identifier of the target entity",
            required: true,
          },
          { name: "options", type: "object", description: "Execution configuration payload" },
          {
            name: "dryRun",
            type: "boolean",
            description: "Simulate action without persisting changes",
          },
        ],
      });
    }

    const isTrajectory = args.includes("--trajectory") || args.includes("--economics");

    if (isTrajectory) {
      console.log("\n📈 Running Complete Multi-Turn Task Trajectory Economics Benchmark...\n");
      const trajectory = await BenchmarkEngine.runTrajectoryBenchmark(fullBenchmarkCatalog);
      console.log(
        `📦 Catalog Size:                     ${trajectory.catalogSize} Enterprise Tools`,
      );
      console.log(`🔄 Task Trajectory Lifetime:         ${trajectory.totalTurns} Turns`);
      console.log(
        `🎯 Task Success Rate:                 ${(trajectory.taskSuccessRate * 100).toFixed(0)}% (Discovered, Loaded, Executed, Inspected)`,
      );
      console.log(
        `🔴 Monolithic Cumulative Tokens:     ~${trajectory.monolithicTotalTokens} tokens`,
      );
      console.log(
        `   - Schema Preload Overhead:        ~${trajectory.monolithicSchemaTokensPerTurn * trajectory.totalTurns} tokens`,
      );
      console.log(
        `   - Raw Uncompacted Payloads:       ~${trajectory.monolithicRawPayloadTokens} tokens`,
      );
      console.log(
        `🟢 SkillPrism Cumulative Tokens:      ~${trajectory.skillPrismTotalTokens} tokens`,
      );
      console.log(
        `   - Zero-State Meta-Tools:          ~${trajectory.skillPrismZeroStateTokens} tokens`,
      );
      console.log(
        `   - Search & Load Discovery:        ~${trajectory.skillPrismSearchOverheadTokens} tokens`,
      );
      console.log(
        `   - Active Tool Ephemeral Schema:   ~${trajectory.skillPrismActiveSchemaTokens} tokens`,
      );
      console.log(
        `   - Compacted Semantic Receipt:     ~${trajectory.skillPrismCompactedPayloadTokens} tokens`,
      );
      console.log(
        `   - Receipt Inspection Queries:     ~${trajectory.skillPrismInspectionTokens} tokens`,
      );
      console.log(`🚀 Net Trajectory Token Savings:     ${trajectory.netTokenSavingsPercent}%`);
      console.log(
        `⚡ Token Efficiency Multiplier:      ${trajectory.tokenEfficiencyMultiplier}x\n`,
      );
    } else {
      const metrics = BenchmarkEngine.runComparison(fullBenchmarkCatalog);
      console.log(`📦 Catalog Size: ${metrics.catalogSize} Enterprise Tools`);
      console.log(
        `🔴 Unoptimized Preload Zero-State: ~${metrics.unoptimizedZeroStateTokens} tokens`,
      );
      console.log(
        `🟢 SkillPrism JIT Zero-State:       ~${metrics.skillPrismZeroStateTokens} tokens`,
      );
      console.log(`🚀 Upfront Token Savings:           ${metrics.tokenSavingsPercentage}%`);
      console.log(`⏱️ Average Search Latency:          ${metrics.searchLatencyMs} ms`);
      console.log(
        `💾 Payload Compaction Savings:      ${metrics.averageExecutionCompactionSavingsPercent}%\n`,
      );
      console.log(
        "💡 Tip: Run 'skillprism benchmark --trajectory' to measure complete multi-turn lifecycle economics.\n",
      );
    }
  } else if (command === "sync") {
    console.log("\n🌐 Ingesting Tools into Out-of-Context Index...\n");
    const res = await DevShelfSync.syncToCatalog(index);
    if (res.isFallback) {
      console.log(
        `ℹ️ [Offline Mode] Ingested ${res.totalSynced} seed community tools (live directory unavailable).`,
      );
    } else {
      console.log(
        `✅ Successfully synced ${res.totalSynced} verified tools from DevShelf directory!`,
      );
    }
    console.log("📊 Categories ingested:", res.categories);
    await fs.writeFile(CATALOG_FILE, index.exportToJson(), "utf8");
    console.log("💾 Saved updated catalog to .skillprism.json");
  } else if (command === "proxy") {
    const isStdio = args.includes("--stdio");
    const isSimulate = args.includes("--dry-run-simulation") || args.includes("--simulate");
    const noTurnAdvance = args.includes("--no-turn-advance");
    const isolateSessions = args.includes("--isolate-sessions");

    let authToken: string | undefined;
    const authIdx = args.indexOf("--auth-token");
    if (authIdx !== -1 && args[authIdx + 1]) {
      authToken = args[authIdx + 1];
    }

    let allowedOrigins: string[] | undefined;
    const originsIdx = args.indexOf("--allowed-origins");
    if (originsIdx !== -1 && args[originsIdx + 1]) {
      allowedOrigins = args[originsIdx + 1].split(",").map((s) => s.trim());
    }

    let maxBodySizeBytes: number | undefined;
    const maxSizeIdx = args.indexOf("--max-body-size");
    if (maxSizeIdx !== -1 && args[maxSizeIdx + 1]) {
      maxBodySizeBytes = Number.parseInt(args[maxSizeIdx + 1], 10) || undefined;
    }

    let turnTtl = 3;
    const turnTtlIdx = args.indexOf("--turn-ttl");
    if (turnTtlIdx !== -1 && args[turnTtlIdx + 1]) {
      turnTtl = Number.parseInt(args[turnTtlIdx + 1], 10) || 3;
    }

    let idleTtlMs = 1000 * 60 * 10; // 10 minutes default
    const idleTtlIdx = args.indexOf("--idle-ttl");
    if (idleTtlIdx !== -1 && args[idleTtlIdx + 1]) {
      const seconds = Number.parseInt(args[idleTtlIdx + 1], 10) || 600;
      idleTtlMs = seconds * 1000;
    }

    const harness = new JitHarness(index, turnTtl, idleTtlMs);
    const interceptor = new McpProtocolInterceptor(harness, index);
    interceptor.setSimulationMode(isSimulate);
    if (noTurnAdvance) {
      interceptor.setAutoStepTurns(false);
    }

    // Initialize Upstream MCP Manager
    const { UpstreamManager } = await import("./upstream.js");
    const upstreamManager = new UpstreamManager();

    let configPath: string | undefined;
    const configIdx = args.indexOf("--config");
    if (configIdx !== -1 && args[configIdx + 1]) {
      configPath = path.resolve(process.cwd(), args[configIdx + 1]);
    }

    try {
      const connectedCount = await upstreamManager.loadFromMcpConfig(configPath, index);
      interceptor.setUpstreamManager(upstreamManager);
      if (connectedCount > 0 && !isStdio) {
        console.log(`🔌 Connected to ${connectedCount} upstream MCP servers from configuration`);
      }
    } catch (err: any) {
      if (!isStdio) {
        console.warn(`⚠️ Warning: Failed to connect upstream servers: ${err.message}`);
      }
    }

    let federationRegistry: import("./federation.js").FederatedSkillRegistry | undefined;
    if (process.env.SKILLPRISM_FEDERATION === "true") {
      const { FederatedSkillRegistry } = await import("./federation.js");
      federationRegistry = new FederatedSkillRegistry(
        process.env.SKILLPRISM_NODE_ID,
        process.env.SKILLPRISM_AGENT_ROLE || "skillprism-gateway",
      );
      await federationRegistry.initialize();
    }

    const proxy = new SkillPrismProxyServer(interceptor);

    const cleanup = async () => {
      await proxy.close();
      if (federationRegistry) {
        await federationRegistry.close();
      }
      await upstreamManager.closeAll();
      process.exit(0);
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);

    let port = Number.parseInt(process.env.PORT || "", 10) || 8080;
    const portIdx = args.indexOf("--port");
    if (portIdx !== -1 && args[portIdx + 1]) {
      port = Number.parseInt(args[portIdx + 1], 10) || 8080;
    }

    let host = process.env.SKILLPRISM_HOST || process.env.HOST || "127.0.0.1";
    const hostIdx = args.indexOf("--host");
    if (hostIdx !== -1 && args[hostIdx + 1]) {
      host = args[hostIdx + 1];
    }

    // Optional Enterprise Runtime Wiring (Zero-config standalone remains default)
    let redisSentinelConfig:
      | {
          masterName: string;
          sentinels: Array<{ host: string; port: number; zone?: string }>;
          preferredZone?: string;
        }
      | undefined;
    if (process.env.SKILLPRISM_REDIS_SENTINELS) {
      const sentinels = process.env.SKILLPRISM_REDIS_SENTINELS.split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const [sHost, sPort, zone] = entry.split(":");
          return {
            host: sHost || "127.0.0.1",
            port: Number.parseInt(sPort || "26379", 10) || 26379,
            ...(zone ? { zone } : {}),
          };
        });
      if (sentinels.length > 0) {
        redisSentinelConfig = {
          masterName: process.env.SKILLPRISM_REDIS_MASTER || "mymaster",
          sentinels,
          preferredZone: process.env.SKILLPRISM_PREFERRED_ZONE,
        };
      }
    } else if (process.env.SKILLPRISM_SHARED_CACHE === "true") {
      redisSentinelConfig = {
        masterName: process.env.SKILLPRISM_REDIS_MASTER || "mymaster",
        sentinels: [{ host: "127.0.0.1", port: 26379, zone: "az-1" }],
      };
    }

    const taintWebhookUrl = process.env.SKILLPRISM_TAINT_WEBHOOK_URL;

    if (isStdio) {
      if (taintWebhookUrl) {
        interceptor.setTaintGuardPolicy({ webhookUrl: taintWebhookUrl });
      }
      if (federationRegistry) {
        interceptor.setFederationRegistry(federationRegistry);
      }
      proxy.startStdio();
    } else {
      if (isSimulate) {
        console.log("🧪 Running in simulation mode (--dry-run-simulation enabled)");
      }
      if (authToken) {
        console.log("🔒 HTTP Bearer Authentication enabled");
      }
      if (isolateSessions) {
        console.log("👥 Multi-tenant Session Isolation enabled");
      }
      await proxy.startHttp({
        port,
        host,
        authToken,
        allowedOrigins,
        maxBodySizeBytes,
        enableSessionIsolation: isolateSessions,
        ...(redisSentinelConfig ? { redisSentinelConfig } : {}),
        ...(federationRegistry ? { federationRegistry } : {}),
        ...(taintWebhookUrl ? { taintGuard: { webhookUrl: taintWebhookUrl } } : {}),
      });
    }
  } else if (command === "graph" || command === "visualize") {
    const { buildVisualGraphData, exportGraphVisualizerFile } = await import(
      "./graph-visualizer.js"
    );
    let outPath = "skillprism-graph.html";
    const outIdx = args.indexOf("--output");
    if (outIdx !== -1 && args[outIdx + 1]) outPath = args[outIdx + 1];

    const allSkills = index.getAllSkills ? index.getAllSkills() : sampleSkills;
    const graphData = buildVisualGraphData(allSkills);
    exportGraphVisualizerFile(graphData, outPath);
    console.log(`\n🔮 Interactive D3 Tool Graph Explorer generated at: ${outPath}`);
    console.log(
      `   Tools: ${graphData.metrics.totalTools} | Categories: ${graphData.metrics.totalCategories} | Connections: ${graphData.metrics.totalEdges}`,
    );
  } else if (command === "budget") {
    const { inferModelContextWindow, computeContextBudget } = await import("./context-budget.js");
    const targetModel = args[1] || "claude-3-5-sonnet";
    const { capacityTokens, modelName } = inferModelContextWindow(targetModel);
    const budget = computeContextBudget(capacityTokens, modelName);
    console.log(`\n🧠 Context Window Dynamic Budget for '${modelName}':`);
    console.log(JSON.stringify(budget, null, 2));
  } else if (command === "stats") {
    const stats = index.getStats();
    console.log("\n📊 SkillPrism Index Telemetry:");
    console.log(JSON.stringify(stats, null, 2));
  } else {
    console.log(`
📚 SkillPrism v${SKILLPRISM_VERSION} — Progressive Skill Disclosure Engine

USAGE:
  skillprism init [--cursor|--claude|--all] Non-destructive config initializer (.mcp.json, CLAUDE.md)
  skillprism search <intent>               Search out-of-context tool index by intent
  skillprism add <mcp-endpoint>            Fetch & register tools from remote MCP server
  skillprism import <openapi.json>         Convert OpenAPI 3.0 or JSON catalog into tools
  skillprism benchmark [--trajectory]      Run token savings & multi-turn trajectory economics benchmark
  skillprism sync                          Ingest community tools into out-of-context index
  skillprism proxy [--stdio|--port 8080]   Start transparent MCP proxy (forwards to real upstream tools)
                   [--host <addr>]         HTTP bind host address (default: 127.0.0.1)
                   [--turn-ttl <N>]        Turns before inactive tools expire (default: 3)
                   [--idle-ttl <seconds>]  Seconds before inactive tools expire (default: 600)
                   [--no-turn-advance]     Disable automatic turn advancement on tool execution
                   [--dry-run-simulation]  Opt into simulated execution for local mock testing
                   [--auth-token <token>]  Require HTTP Bearer Token authentication
                   [--allowed-origins <s>] Comma-separated allowed CORS origins
                   [--max-body-size <N>]   Maximum HTTP payload size in bytes (default: 2MB)
                   [--isolate-sessions]    Enable multi-tenant session isolation (mcp-session-id)
                   [--config <file>]       Path to custom MCP servers config (default: .mcp.json)
  skillprism graph [--output <file.html>]  Render interactive D3 visual graph of tool clusters & heatmaps
  skillprism budget [model-name]           Inspect dynamic context window budget for host LLM
  skillprism stats                         Inspect catalog token savings and metrics

EXAMPLES:
  $ npx @ritualdev-lab/skillprism init --cursor
  $ npx @ritualdev-lab/skillprism search "upload file to s3"
  $ npx @ritualdev-lab/skillprism proxy --stdio --turn-ttl 5
  $ npx @ritualdev-lab/skillprism proxy --port 8080 --auth-token secret-token --dry-run-simulation
`);
  }
}

main().catch(console.error);
