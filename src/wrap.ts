import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FinOpsMetricsExporter, getDefaultTelemetryPath } from "./finops-exporter.js";
import { JitHarness } from "./harness.js";
import { SkillIndex } from "./index-store.js";
import { createTimestampedBackup } from "./init.js";
import { McpProtocolInterceptor } from "./interceptor.js";
import { SkillPrismProxyServer } from "./proxy-server.js";
import { type McpConfigFormat, UpstreamManager, type UpstreamServerConfig } from "./upstream.js";

export type SupportedIdeTarget =
  | "project"
  | "cursor"
  | "claude"
  | "claude-desktop"
  | "windsurf"
  | "antigravity"
  | "all";

export interface DiscoveredMcpConfig {
  target: Exclude<SupportedIdeTarget, "all">;
  configPath: string;
}

export interface WrapConfigOptions {
  upstreamsPath?: string;
  backup?: boolean;
  force?: boolean;
}

export interface WrapConfigResult {
  configPath: string;
  upstreamsPath: string;
  wrappedServers: number;
  serverNames: string[];
  alreadyWrapped: boolean;
  backupPath?: string;
}

export interface UnwrapConfigResult {
  configPath: string;
  restored: boolean;
  restoredServers: string[];
  source: "pre-wrap-backup" | "upstreams-manifest" | "none";
}

export interface ParsedWrapArgs {
  mode: "config" | "command";
  configPath?: string;
  ideTargets: SupportedIdeTarget[];
  serverName?: string;
  port?: number;
  host?: string;
  authToken?: string;
  turnTtl: number;
  idleTtlMs: number;
  simulate: boolean;
  noTurnAdvance: boolean;
  printStats: boolean;
  model?: string;
  costPerMillion?: number;
  telemetryPath?: string;
  force: boolean;
  backup: boolean;
  command?: string;
  commandArgs: string[];
}

export interface WrapCommandRunOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  serverName?: string;
  port?: number;
  host?: string;
  authToken?: string;
  turnTtl?: number;
  idleTtlMs?: number;
  simulate?: boolean;
  noTurnAdvance?: boolean;
  telemetryPath?: string;
  model?: string;
  costPerMillion?: number;
  printStatsOnExit?: boolean;
  inputStream?: NodeJS.ReadableStream;
  outputStream?: NodeJS.WritableStream;
  registerSignalHandlers?: boolean;
}

export interface ActiveWrappedServerHandle {
  index: SkillIndex;
  harness: JitHarness;
  interceptor: McpProtocolInterceptor;
  proxy: SkillPrismProxyServer;
  upstreamManager: UpstreamManager;
  metricsExporter: FinOpsMetricsExporter;
  importedTools: string[];
  close: () => Promise<void>;
}

function isSkillPrismEntry(serverName: string, cfg: UpstreamServerConfig | undefined): boolean {
  if (!cfg || typeof cfg !== "object") return false;
  if (serverName.toLowerCase() === "skillprism") return true;
  if (typeof cfg.command === "string" && cfg.command.toLowerCase().includes("skillprism")) {
    return true;
  }
  if (
    Array.isArray(cfg.args) &&
    cfg.args.some((arg) => typeof arg === "string" && arg.toLowerCase().includes("skillprism"))
  ) {
    return true;
  }
  return false;
}

function defaultUpstreamsPathForConfig(configPath: string): string {
  const dir = path.dirname(configPath);
  const base = path.basename(configPath, path.extname(configPath));
  if (base === ".mcp") {
    return path.join(dir, ".skillprism-upstreams.json");
  }
  return path.join(dir, `${base}.skillprism-upstreams.json`);
}

function getPreWrapBackupPath(configPath: string): string {
  return `${configPath}.pre-wrap.bak`;
}

export function getCandidateIdeConfigPaths(
  cwd = process.cwd(),
  homeDir = os.homedir(),
  platform = process.platform,
  appDataDir = process.env.APPDATA,
): DiscoveredMcpConfig[] {
  const candidates: DiscoveredMcpConfig[] = [
    { target: "project", configPath: path.resolve(cwd, ".mcp.json") },
    { target: "cursor", configPath: path.resolve(homeDir, ".cursor", "mcp.json") },
    { target: "claude", configPath: path.resolve(homeDir, ".claude.json") },
    {
      target: "windsurf",
      configPath: path.resolve(homeDir, ".codeium", "windsurf", "mcp_config.json"),
    },
    {
      target: "antigravity",
      configPath: path.resolve(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    },
  ];

  if (platform === "win32" && appDataDir) {
    candidates.push({
      target: "claude-desktop",
      configPath: path.resolve(appDataDir, "Claude", "claude_desktop_config.json"),
    });
  } else if (platform === "darwin") {
    candidates.push({
      target: "claude-desktop",
      configPath: path.resolve(
        homeDir,
        "Library",
        "Application Support",
        "Claude",
        "claude_desktop_config.json",
      ),
    });
  } else {
    candidates.push({
      target: "claude-desktop",
      configPath: path.resolve(homeDir, ".config", "Claude", "claude_desktop_config.json"),
    });
  }

  return candidates;
}

export async function discoverIdeMcpConfigs(options?: {
  cwd?: string;
  ide?: SupportedIdeTarget | SupportedIdeTarget[];
  homeDir?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
}): Promise<DiscoveredMcpConfig[]> {
  const requestedRaw = options?.ide
    ? Array.isArray(options.ide)
      ? options.ide
      : [options.ide]
    : (["all"] as SupportedIdeTarget[]);
  const wantsAll = requestedRaw.includes("all");
  const requestedSet = new Set(requestedRaw);

  const candidates = getCandidateIdeConfigPaths(
    options?.cwd,
    options?.homeDir,
    options?.platform,
    options?.appDataDir,
  );

  const found: DiscoveredMcpConfig[] = [];
  for (const c of candidates) {
    if (!wantsAll && !requestedSet.has(c.target)) continue;
    try {
      await fs.access(c.configPath);
      found.push(c);
    } catch {
      // Config not present on machine
    }
  }
  return found;
}

export async function wrapMcpConfig(
  configPath: string,
  options: WrapConfigOptions = {},
): Promise<WrapConfigResult> {
  const resolvedConfig = path.resolve(configPath);
  const upstreamsPath = path.resolve(
    options.upstreamsPath || defaultUpstreamsPathForConfig(resolvedConfig),
  );

  let rawContent: string;
  try {
    rawContent = await fs.readFile(resolvedConfig, "utf8");
  } catch (err: any) {
    throw new Error(`Cannot read MCP config at '${resolvedConfig}': ${err.message}`);
  }

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err: any) {
    if (!options.force) {
      throw new Error(
        `Invalid JSON in '${resolvedConfig}': ${err.message}. Pass --force to skip parse protection.`,
      );
    }
    parsed = {};
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    parsed = {};
  }

  const servers =
    parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? (parsed.mcpServers as Record<string, UpstreamServerConfig>)
      : {};

  const extracted: Record<string, UpstreamServerConfig> = {};
  let hasSkillPrism = false;

  for (const [name, cfg] of Object.entries(servers)) {
    if (isSkillPrismEntry(name, cfg)) {
      hasSkillPrism = true;
      continue;
    }
    extracted[name] = cfg;
  }

  const serverNames = Object.keys(extracted);
  if (serverNames.length === 0) {
    return {
      configPath: resolvedConfig,
      upstreamsPath,
      wrappedServers: 0,
      serverNames: [],
      alreadyWrapped: hasSkillPrism,
    };
  }

  // Merge extracted servers with any existing upstream manifest so re-wrapping adds new servers safely
  let existingUpstreams: Record<string, UpstreamServerConfig> = {};
  try {
    const rawUpstreams = await fs.readFile(upstreamsPath, "utf8");
    const parsedUpstreams = JSON.parse(rawUpstreams) as McpConfigFormat;
    if (parsedUpstreams?.mcpServers && typeof parsedUpstreams.mcpServers === "object") {
      existingUpstreams = parsedUpstreams.mcpServers;
    }
  } catch {
    // No existing upstreams file yet
  }

  const mergedUpstreams: McpConfigFormat = {
    mcpServers: {
      ...existingUpstreams,
      ...extracted,
    },
  };

  await fs.mkdir(path.dirname(upstreamsPath), { recursive: true });
  await fs.writeFile(upstreamsPath, `${JSON.stringify(mergedUpstreams, null, 2)}\n`, "utf8");

  let backupPath: string | undefined;
  if (options.backup !== false) {
    const preWrapPath = getPreWrapBackupPath(resolvedConfig);
    try {
      await fs.access(preWrapPath);
    } catch {
      await fs.writeFile(preWrapPath, rawContent, "utf8");
    }
    backupPath = (await createTimestampedBackup(resolvedConfig)) ?? preWrapPath;
  }

  const wrappedConfig = {
    ...parsed,
    mcpServers: {
      skillprism: {
        command: "npx",
        args: ["-y", "@ritualdev-lab/skillprism", "proxy", "--stdio", "--config", upstreamsPath],
      },
    },
  };

  await fs.writeFile(resolvedConfig, `${JSON.stringify(wrappedConfig, null, 2)}\n`, "utf8");

  return {
    configPath: resolvedConfig,
    upstreamsPath,
    wrappedServers: serverNames.length,
    serverNames,
    alreadyWrapped: false,
    backupPath,
  };
}

export async function unwrapMcpConfig(configPath: string): Promise<UnwrapConfigResult> {
  const resolvedConfig = path.resolve(configPath);
  const preWrapPath = getPreWrapBackupPath(resolvedConfig);

  try {
    const backupRaw = await fs.readFile(preWrapPath, "utf8");
    const backupParsed = JSON.parse(backupRaw) as McpConfigFormat;
    const restoredServers = Object.keys(backupParsed.mcpServers || {});
    await fs.writeFile(resolvedConfig, backupRaw, "utf8");
    return {
      configPath: resolvedConfig,
      restored: true,
      restoredServers,
      source: "pre-wrap-backup",
    };
  } catch {
    // Fall back to inspecting the SkillPrism --config manifest if pre-wrap.bak is missing
  }

  try {
    const currentRaw = await fs.readFile(resolvedConfig, "utf8");
    const currentParsed = JSON.parse(currentRaw) as Record<string, any>;
    const spEntry = currentParsed?.mcpServers?.skillprism as UpstreamServerConfig | undefined;
    const configFlagIdx = Array.isArray(spEntry?.args) ? spEntry.args.indexOf("--config") : -1;
    const upstreamsFile =
      configFlagIdx !== -1 && spEntry?.args?.[configFlagIdx + 1]
        ? path.resolve(path.dirname(resolvedConfig), spEntry.args[configFlagIdx + 1])
        : defaultUpstreamsPathForConfig(resolvedConfig);

    const upstreamsRaw = await fs.readFile(upstreamsFile, "utf8");
    const upstreamsParsed = JSON.parse(upstreamsRaw) as McpConfigFormat;
    const upstreamServers = upstreamsParsed.mcpServers || {};
    const restoredServers = Object.keys(upstreamServers);

    if (restoredServers.length === 0) {
      return {
        configPath: resolvedConfig,
        restored: false,
        restoredServers: [],
        source: "none",
      };
    }

    const restoredConfig = {
      ...currentParsed,
      mcpServers: upstreamServers,
    };
    await fs.writeFile(resolvedConfig, `${JSON.stringify(restoredConfig, null, 2)}\n`, "utf8");
    return {
      configPath: resolvedConfig,
      restored: true,
      restoredServers,
      source: "upstreams-manifest",
    };
  } catch {
    return {
      configPath: resolvedConfig,
      restored: false,
      restoredServers: [],
      source: "none",
    };
  }
}

export function parseWrapCliArgs(args: string[]): ParsedWrapArgs {
  const ideTargets: SupportedIdeTarget[] = [];
  let configPath: string | undefined;
  let serverName: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let authToken: string | undefined;
  let turnTtl = 3;
  let idleTtlMs = 1000 * 60 * 10;
  let simulate = false;
  let noTurnAdvance = false;
  let printStats = false;
  let model: string | undefined;
  let costPerMillion: number | undefined;
  let telemetryPath: string | undefined;
  let force = false;
  let backup = true;
  let command: string | undefined;
  let commandArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];

    if (token === "--") {
      command = args[i + 1];
      commandArgs = args.slice(i + 2);
      break;
    }

    if (!token.startsWith("-")) {
      command = token;
      commandArgs = args.slice(i + 1);
      break;
    }

    if (token === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (token === "--ide" && args[i + 1]) {
      const vals = args[++i]
        .split(",")
        .map((v) => v.trim().toLowerCase() as SupportedIdeTarget)
        .filter(Boolean);
      ideTargets.push(...vals);
    } else if (token === "--name" && args[i + 1]) {
      serverName = args[++i];
    } else if (token === "--port" && args[i + 1]) {
      const parsedPort = Number.parseInt(args[++i], 10);
      if (Number.isFinite(parsedPort)) port = parsedPort;
    } else if (token === "--host" && args[i + 1]) {
      host = args[++i];
    } else if (token === "--auth-token" && args[i + 1]) {
      authToken = args[++i];
    } else if (token === "--turn-ttl" && args[i + 1]) {
      turnTtl = Number.parseInt(args[++i], 10) || 3;
    } else if (token === "--idle-ttl" && args[i + 1]) {
      idleTtlMs = (Number.parseInt(args[++i], 10) || 600) * 1000;
    } else if (token === "--dry-run-simulation" || token === "--simulate") {
      simulate = true;
    } else if (token === "--no-turn-advance") {
      noTurnAdvance = true;
    } else if (token === "--stats") {
      printStats = true;
    } else if (token === "--model" && args[i + 1]) {
      model = args[++i];
    } else if (token === "--cost-per-million" && args[i + 1]) {
      const parsedCost = Number.parseFloat(args[++i]);
      if (Number.isFinite(parsedCost)) costPerMillion = parsedCost;
    } else if (token === "--telemetry-file" && args[i + 1]) {
      telemetryPath = args[++i];
    } else if (token === "--force") {
      force = true;
    } else if (token === "--no-backup") {
      backup = false;
    }
  }

  return {
    mode: command ? "command" : "config",
    configPath,
    ideTargets,
    serverName,
    port,
    host,
    authToken,
    turnTtl,
    idleTtlMs,
    simulate,
    noTurnAdvance,
    printStats,
    model,
    costPerMillion,
    telemetryPath,
    force,
    backup,
    command,
    commandArgs,
  };
}

export async function startWrappedStdioServer(
  options: WrapCommandRunOptions,
): Promise<ActiveWrappedServerHandle> {
  const index = new SkillIndex();
  const harness = new JitHarness(index, options.turnTtl ?? 3, options.idleTtlMs ?? 600_000);
  const metricsExporter = new FinOpsMetricsExporter({
    persistPath: options.telemetryPath ?? getDefaultTelemetryPath(),
    model: options.model,
    costPerMillion: options.costPerMillion,
    loadExisting: true,
    countSession: true,
  });

  const interceptor = new McpProtocolInterceptor(harness, index);
  interceptor.setSimulationMode(Boolean(options.simulate));
  if (options.noTurnAdvance) {
    interceptor.setAutoStepTurns(false);
  }
  interceptor.setMetricsExporter(metricsExporter);

  const upstreamManager = new UpstreamManager();
  const serverLabel =
    options.serverName ||
    path
      .basename(options.command)
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]/g, "-") ||
    "wrapped-upstream";

  const importedTools = await upstreamManager.registerServer(serverLabel, {
    command: options.command,
    args: options.args || [],
    ...(options.env ? { env: options.env } : {}),
  });

  const defs = upstreamManager.getServerToolDefinitions(serverLabel);
  index.importFromMcp(
    defs.length > 0 ? defs : importedTools.map((name) => ({ name })),
    serverLabel,
  );
  interceptor.setUpstreamManager(upstreamManager);

  const proxy = new SkillPrismProxyServer(interceptor);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    metricsExporter.flushToDisk();
    if (options.printStatsOnExit) {
      const snap = metricsExporter.getSnapshot();
      process.stderr.write(
        `\n[SkillPrism] Session Savings: ${snap.tokensSavedTotal.toLocaleString()} tokens saved ($${snap.computeDollarsSavedTotal.toFixed(4)} @ ${snap.modelName})\n`,
      );
    }
    await proxy.close();
    await upstreamManager.closeAll();
  };

  if (options.port !== undefined) {
    await proxy.startHttp({
      port: options.port,
      host: options.host || "127.0.0.1",
      authToken: options.authToken,
      metricsExporter,
    });
    if (!options.authToken && !process.env.SKILLPRISM_AUTH_TOKEN) {
      process.stderr.write(
        `[SkillPrism] HTTP Bearer token (ephemeral): ${proxy.getAuthToken()}\n`,
      );
    }
  } else {
    proxy.startStdio(options.inputStream, options.outputStream);
    const stdinStream = options.inputStream ?? process.stdin;
    stdinStream.once("end", () => {
      void close();
    });
  }

  if (options.registerSignalHandlers) {
    const onSignal = async () => {
      await close();
      process.exit(0);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  return {
    index,
    harness,
    interceptor,
    proxy,
    upstreamManager,
    metricsExporter,
    importedTools,
    close,
  };
}
