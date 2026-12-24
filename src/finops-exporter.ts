import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MODEL_PRICING_USD_PER_MILLION: Record<string, number> = {
  "claude-sonnet-4": 3.0,
  "claude-3-7-sonnet": 3.0,
  "claude-3-5-sonnet": 3.0,
  "claude-opus-4": 15.0,
  "claude-3-opus": 15.0,
  "claude-3-5-haiku": 0.8,
  "claude-haiku": 0.8,
  "gpt-4o": 2.5,
  "gpt-4o-mini": 0.15,
  o3: 10.0,
  o1: 15.0,
  "gemini-2.5-pro": 1.25,
  "gemini-1.5-pro": 1.25,
  "gemini-2.5-flash": 0.15,
  "gemini-2.0-flash": 0.15,
  default: 3.0,
};

export interface ModelPricingInfo {
  modelName: string;
  costPerMillion: number;
}

export function resolveModelPricing(
  model?: string,
  explicitCostPerMillion?: number,
): ModelPricingInfo {
  if (typeof explicitCostPerMillion === "number" && Number.isFinite(explicitCostPerMillion) && explicitCostPerMillion >= 0) {
    return {
      modelName: model || "custom",
      costPerMillion: explicitCostPerMillion,
    };
  }
  const normalized = (model || process.env.SKILLPRISM_MODEL || "claude-sonnet-4")
    .trim()
    .toLowerCase();
  if (MODEL_PRICING_USD_PER_MILLION[normalized] !== undefined) {
    return { modelName: normalized, costPerMillion: MODEL_PRICING_USD_PER_MILLION[normalized] };
  }
  for (const [key, rate] of Object.entries(MODEL_PRICING_USD_PER_MILLION)) {
    if (key !== "default" && normalized.includes(key)) {
      return { modelName: normalized, costPerMillion: rate };
    }
  }
  const envRate = Number.parseFloat(process.env.SKILLPRISM_COST_PER_MILLION || "");
  if (Number.isFinite(envRate) && envRate >= 0) {
    return { modelName: normalized, costPerMillion: envRate };
  }
  return { modelName: normalized || "claude-sonnet-4", costPerMillion: MODEL_PRICING_USD_PER_MILLION.default };
}

export function getDefaultTelemetryPath(): string {
  if (process.env.SKILLPRISM_TELEMETRY_PATH) {
    return path.resolve(process.env.SKILLPRISM_TELEMETRY_PATH);
  }
  return path.join(os.homedir(), ".skillprism", "telemetry.json");
}

export interface FinOpsTurnRecord {
  originalTokens: number;
  compactedTokens: number;
  cachedTokens: number;
  latencyMs: number;
  costPerMillion?: number;
  toolName?: string;
  serverName?: string;
  schemaTokensSaved?: number;
  payloadTokensSaved?: number;
  receiptsCreated?: number;
}

export interface EntitySavingsStats {
  calls: number;
  tokensSaved: number;
  dollarsSaved: number;
}

export interface FinOpsMetricsSnapshot {
  tokensOriginalTotal: number;
  tokensCompactedTotal: number;
  tokensCachedTotal: number;
  tokensSavedTotal: number;
  schemaTokensSavedTotal: number;
  payloadTokensSavedTotal: number;
  receiptsCompactedCount: number;
  toolsListCallsCount: number;
  sessionsCount: number;
  computeDollarsSavedTotal: number;
  compactionRatio: number;
  p50LatencyMs: number;
  p90LatencyMs: number;
  p99LatencyMs: number;
  turnsRecorded: number;
  modelName: string;
  costPerMillionUsed: number;
  byServer: Record<string, EntitySavingsStats>;
  byTool: Record<string, EntitySavingsStats>;
  updatedAt: string;
}

export interface FinOpsExporterOptions {
  persistPath?: string;
  model?: string;
  costPerMillion?: number;
  loadExisting?: boolean;
  countSession?: boolean;
}

interface PendingTelemetryDelta {
  tokensOriginalTotal: number;
  tokensCompactedTotal: number;
  tokensCachedTotal: number;
  schemaTokensSavedTotal: number;
  payloadTokensSavedTotal: number;
  receiptsCompactedCount: number;
  toolsListCallsCount: number;
  sessionsCount: number;
  computeDollarsSavedTotal: number;
  turnsRecorded: number;
  latencies: number[];
  byServer: Record<string, EntitySavingsStats>;
  byTool: Record<string, EntitySavingsStats>;
}

function emptyDelta(): PendingTelemetryDelta {
  return {
    tokensOriginalTotal: 0,
    tokensCompactedTotal: 0,
    tokensCachedTotal: 0,
    schemaTokensSavedTotal: 0,
    payloadTokensSavedTotal: 0,
    receiptsCompactedCount: 0,
    toolsListCallsCount: 0,
    sessionsCount: 0,
    computeDollarsSavedTotal: 0,
    turnsRecorded: 0,
    latencies: [],
    byServer: {},
    byTool: {},
  };
}

function mergeEntityMap(
  target: Record<string, EntitySavingsStats>,
  source: Record<string, EntitySavingsStats>,
): void {
  for (const [key, stats] of Object.entries(source)) {
    const existing = target[key] || { calls: 0, tokensSaved: 0, dollarsSaved: 0 };
    existing.calls += stats.calls || 0;
    existing.tokensSaved += stats.tokensSaved || 0;
    existing.dollarsSaved = Number((existing.dollarsSaved + (stats.dollarsSaved || 0)).toFixed(6));
    target[key] = existing;
  }
}

export class FinOpsMetricsExporter {
  private tokensOriginalTotal = 0;
  private tokensCompactedTotal = 0;
  private tokensCachedTotal = 0;
  private schemaTokensSavedTotal = 0;
  private payloadTokensSavedTotal = 0;
  private receiptsCompactedCount = 0;
  private toolsListCallsCount = 0;
  private sessionsCount = 0;
  private computeDollarsSavedTotal = 0;
  private totalTurnsRecorded = 0;
  private latencies: number[] = [];
  private byServer: Record<string, EntitySavingsStats> = {};
  private byTool: Record<string, EntitySavingsStats> = {};
  private updatedAt: string = new Date().toISOString();
  private readonly maxReservoirSize = 1000;

  private persistPath?: string;
  private modelName: string;
  private defaultCostPerMillion: number;
  private pending: PendingTelemetryDelta = emptyDelta();
  private sessionCounted = false;

  constructor(options: FinOpsExporterOptions = {}) {
    const pricing = resolveModelPricing(options.model, options.costPerMillion);
    this.modelName = pricing.modelName;
    this.defaultCostPerMillion = pricing.costPerMillion;
    this.persistPath = options.persistPath;

    if (this.persistPath && options.loadExisting !== false) {
      this.loadFromFile(this.persistPath);
    }
    if (options.countSession) {
      this.markSessionStarted();
    }
  }

  public setDefaultPricing(model?: string, costPerMillion?: number): void {
    const pricing = resolveModelPricing(model, costPerMillion);
    this.modelName = pricing.modelName;
    this.defaultCostPerMillion = pricing.costPerMillion;
  }

  public getPersistPath(): string | undefined {
    return this.persistPath;
  }

  public enablePersistence(filePath: string, loadExisting = true): void {
    this.persistPath = filePath;
    if (loadExisting) {
      this.loadFromFile(filePath);
    }
  }

  public markSessionStarted(): void {
    if (this.sessionCounted) return;
    this.sessionCounted = true;
    this.sessionsCount += 1;
    this.pending.sessionsCount += 1;
    this.updatedAt = new Date().toISOString();
  }

  public recordToolsListSavings(
    fullCatalogTokens: number,
    presentedTokens: number,
    latencyMs = 0.2,
  ): void {
    const orig = Math.max(0, Math.round(fullCatalogTokens));
    const compacted = Math.max(0, Math.min(orig, Math.round(presentedTokens)));
    const saved = Math.max(0, orig - compacted);
    const dollarsSaved = (saved / 1_000_000) * this.defaultCostPerMillion;

    this.tokensOriginalTotal += orig;
    this.tokensCompactedTotal += compacted;
    this.schemaTokensSavedTotal += saved;
    this.toolsListCallsCount += 1;
    this.computeDollarsSavedTotal += dollarsSaved;
    this.totalTurnsRecorded += 1;
    this.updatedAt = new Date().toISOString();

    this.pending.tokensOriginalTotal += orig;
    this.pending.tokensCompactedTotal += compacted;
    this.pending.schemaTokensSavedTotal += saved;
    this.pending.toolsListCallsCount += 1;
    this.pending.computeDollarsSavedTotal += dollarsSaved;
    this.pending.turnsRecorded += 1;

    this.pushLatency(latencyMs);
  }

  public recordCacheHit(
    toolName: string,
    savedTokens: number,
    serverName?: string,
    latencyMs = 0.2,
  ): void {
    const saved = Math.max(0, Math.round(savedTokens));
    const dollarsSaved = (saved / 1_000_000) * this.defaultCostPerMillion;

    this.tokensOriginalTotal += saved;
    this.tokensCachedTotal += saved;
    this.payloadTokensSavedTotal += saved;
    this.computeDollarsSavedTotal += dollarsSaved;
    this.updatedAt = new Date().toISOString();

    this.pending.tokensOriginalTotal += saved;
    this.pending.tokensCachedTotal += saved;
    this.pending.payloadTokensSavedTotal += saved;
    this.pending.computeDollarsSavedTotal += dollarsSaved;

    this.recordEntitySavings(toolName, serverName, saved, dollarsSaved);
    this.pushLatency(latencyMs);
  }

  public recordTurn(record: FinOpsTurnRecord): void {
    const costPerMillion = record.costPerMillion ?? this.defaultCostPerMillion;
    this.tokensOriginalTotal += record.originalTokens;
    this.tokensCompactedTotal += record.compactedTokens;
    this.tokensCachedTotal += record.cachedTokens;

    const tokensSaved = Math.max(0, record.originalTokens - record.compactedTokens);
    const schemaSaved = Math.max(
      0,
      record.schemaTokensSaved ?? Math.max(0, tokensSaved - (record.payloadTokensSaved || 0)),
    );
    const payloadSaved = Math.max(0, record.payloadTokensSaved ?? 0);
    const receipts = Math.max(0, record.receiptsCreated ?? 0);
    const dollarsSaved = (tokensSaved / 1_000_000) * costPerMillion;

    this.schemaTokensSavedTotal += schemaSaved;
    this.payloadTokensSavedTotal += payloadSaved;
    this.receiptsCompactedCount += receipts;
    this.computeDollarsSavedTotal += dollarsSaved;
    this.totalTurnsRecorded += 1;
    this.updatedAt = new Date().toISOString();

    this.pending.tokensOriginalTotal += record.originalTokens;
    this.pending.tokensCompactedTotal += record.compactedTokens;
    this.pending.tokensCachedTotal += record.cachedTokens;
    this.pending.schemaTokensSavedTotal += schemaSaved;
    this.pending.payloadTokensSavedTotal += payloadSaved;
    this.pending.receiptsCompactedCount += receipts;
    this.pending.computeDollarsSavedTotal += dollarsSaved;
    this.pending.turnsRecorded += 1;

    if (record.toolName || record.serverName) {
      this.recordEntitySavings(record.toolName, record.serverName, tokensSaved, dollarsSaved);
    }

    this.pushLatency(record.latencyMs);
  }

  private recordEntitySavings(
    toolName: string | undefined,
    serverName: string | undefined,
    tokensSaved: number,
    dollarsSaved: number,
  ): void {
    if (toolName) {
      const t = this.byTool[toolName] || { calls: 0, tokensSaved: 0, dollarsSaved: 0 };
      t.calls += 1;
      t.tokensSaved += tokensSaved;
      t.dollarsSaved = Number((t.dollarsSaved + dollarsSaved).toFixed(6));
      this.byTool[toolName] = t;

      const pt = this.pending.byTool[toolName] || { calls: 0, tokensSaved: 0, dollarsSaved: 0 };
      pt.calls += 1;
      pt.tokensSaved += tokensSaved;
      pt.dollarsSaved = Number((pt.dollarsSaved + dollarsSaved).toFixed(6));
      this.pending.byTool[toolName] = pt;
    }

    const effectiveServer = serverName || "builtin";
    const s = this.byServer[effectiveServer] || { calls: 0, tokensSaved: 0, dollarsSaved: 0 };
    s.calls += 1;
    s.tokensSaved += tokensSaved;
    s.dollarsSaved = Number((s.dollarsSaved + dollarsSaved).toFixed(6));
    this.byServer[effectiveServer] = s;

    const ps = this.pending.byServer[effectiveServer] || {
      calls: 0,
      tokensSaved: 0,
      dollarsSaved: 0,
    };
    ps.calls += 1;
    ps.tokensSaved += tokensSaved;
    ps.dollarsSaved = Number((ps.dollarsSaved + dollarsSaved).toFixed(6));
    this.pending.byServer[effectiveServer] = ps;
  }

  private pushLatency(latencyMs: number): void {
    this.latencies.push(latencyMs);
    this.pending.latencies.push(latencyMs);
    if (this.latencies.length > this.maxReservoirSize) {
      this.latencies.shift();
    }
    if (this.pending.latencies.length > this.maxReservoirSize) {
      this.pending.latencies.shift();
    }
  }

  private readPersistedPayload(filePath: string): Partial<FinOpsMetricsSnapshot> | null {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return parsed as Partial<FinOpsMetricsSnapshot>;
      }
    } catch {
      // Missing or invalid telemetry file starts fresh
    }
    return null;
  }

  public loadFromFile(filePath: string): boolean {
    const data = this.readPersistedPayload(filePath);
    if (!data) return false;

    this.tokensOriginalTotal = Number(data.tokensOriginalTotal) || 0;
    this.tokensCompactedTotal = Number(data.tokensCompactedTotal) || 0;
    this.tokensCachedTotal = Number(data.tokensCachedTotal) || 0;
    this.schemaTokensSavedTotal = Number(data.schemaTokensSavedTotal) || 0;
    this.payloadTokensSavedTotal = Number(data.payloadTokensSavedTotal) || 0;
    this.receiptsCompactedCount = Number(data.receiptsCompactedCount) || 0;
    this.toolsListCallsCount = Number(data.toolsListCallsCount) || 0;
    this.sessionsCount = Number(data.sessionsCount) || 0;
    this.computeDollarsSavedTotal = Number(data.computeDollarsSavedTotal) || 0;
    this.totalTurnsRecorded = Number(data.turnsRecorded) || 0;
    this.updatedAt = typeof data.updatedAt === "string" ? data.updatedAt : new Date().toISOString();

    this.byServer = data.byServer && typeof data.byServer === "object" ? { ...data.byServer } : {};
    this.byTool = data.byTool && typeof data.byTool === "object" ? { ...data.byTool } : {};

    return true;
  }

  public flushToDisk(filePath = this.persistPath): boolean {
    if (!filePath) return false;

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const existing = this.readPersistedPayload(filePath);
    const mergedOriginal =
      (Number(existing?.tokensOriginalTotal) || 0) + this.pending.tokensOriginalTotal;
    const mergedCompacted =
      (Number(existing?.tokensCompactedTotal) || 0) + this.pending.tokensCompactedTotal;
    const mergedCached = (Number(existing?.tokensCachedTotal) || 0) + this.pending.tokensCachedTotal;
    const mergedSchemaSaved =
      (Number(existing?.schemaTokensSavedTotal) || 0) + this.pending.schemaTokensSavedTotal;
    const mergedPayloadSaved =
      (Number(existing?.payloadTokensSavedTotal) || 0) + this.pending.payloadTokensSavedTotal;
    const mergedReceipts =
      (Number(existing?.receiptsCompactedCount) || 0) + this.pending.receiptsCompactedCount;
    const mergedToolsList =
      (Number(existing?.toolsListCallsCount) || 0) + this.pending.toolsListCallsCount;
    const mergedSessions = (Number(existing?.sessionsCount) || 0) + this.pending.sessionsCount;
    const mergedDollars =
      (Number(existing?.computeDollarsSavedTotal) || 0) + this.pending.computeDollarsSavedTotal;
    const mergedTurns = (Number(existing?.turnsRecorded) || 0) + this.pending.turnsRecorded;

    const mergedByServer: Record<string, EntitySavingsStats> = existing?.byServer
      ? JSON.parse(JSON.stringify(existing.byServer))
      : {};
    mergeEntityMap(mergedByServer, this.pending.byServer);

    const mergedByTool: Record<string, EntitySavingsStats> = existing?.byTool
      ? JSON.parse(JSON.stringify(existing.byTool))
      : {};
    mergeEntityMap(mergedByTool, this.pending.byTool);

    const mergedSaved = Math.max(0, mergedOriginal - mergedCompacted + mergedCached);
    const mergedRatio = mergedOriginal > 0 ? Math.max(0, mergedOriginal - mergedCompacted) / mergedOriginal : 0;

    const currentSnapshot = this.getSnapshot();
    const payload: FinOpsMetricsSnapshot = {
      tokensOriginalTotal: mergedOriginal,
      tokensCompactedTotal: mergedCompacted,
      tokensCachedTotal: mergedCached,
      tokensSavedTotal: Math.max(0, mergedOriginal - mergedCompacted) || mergedSaved,
      schemaTokensSavedTotal: mergedSchemaSaved,
      payloadTokensSavedTotal: mergedPayloadSaved,
      receiptsCompactedCount: mergedReceipts,
      toolsListCallsCount: mergedToolsList,
      sessionsCount: mergedSessions,
      computeDollarsSavedTotal: Number(mergedDollars.toFixed(4)),
      compactionRatio: Number(mergedRatio.toFixed(4)),
      p50LatencyMs: currentSnapshot.p50LatencyMs || Number(existing?.p50LatencyMs) || 0,
      p90LatencyMs: currentSnapshot.p90LatencyMs || Number(existing?.p90LatencyMs) || 0,
      p99LatencyMs: currentSnapshot.p99LatencyMs || Number(existing?.p99LatencyMs) || 0,
      turnsRecorded: mergedTurns,
      modelName: this.modelName,
      costPerMillionUsed: this.defaultCostPerMillion,
      byServer: mergedByServer,
      byTool: mergedByTool,
      updatedAt: new Date().toISOString(),
    };

    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }

    // Re-align in-memory state with merged disk totals and clear delta
    this.tokensOriginalTotal = payload.tokensOriginalTotal;
    this.tokensCompactedTotal = payload.tokensCompactedTotal;
    this.tokensCachedTotal = payload.tokensCachedTotal;
    this.schemaTokensSavedTotal = payload.schemaTokensSavedTotal;
    this.payloadTokensSavedTotal = payload.payloadTokensSavedTotal;
    this.receiptsCompactedCount = payload.receiptsCompactedCount;
    this.toolsListCallsCount = payload.toolsListCallsCount;
    this.sessionsCount = payload.sessionsCount;
    this.computeDollarsSavedTotal = payload.computeDollarsSavedTotal;
    this.totalTurnsRecorded = payload.turnsRecorded;
    this.byServer = payload.byServer;
    this.byTool = payload.byTool;
    this.updatedAt = payload.updatedAt;
    this.pending = emptyDelta();

    return true;
  }

  public static resetPersistedTelemetry(filePath = getDefaultTelemetryPath()): boolean {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  public getSnapshot(): FinOpsMetricsSnapshot {
    const sortedLatencies = [...this.latencies].sort((a, b) => a - b);
    const count = sortedLatencies.length;

    const p50 = count > 0 ? sortedLatencies[Math.floor(count * 0.5)] : 0;
    const p90 = count > 0 ? sortedLatencies[Math.floor(count * 0.9)] : 0;
    const p99 = count > 0 ? sortedLatencies[Math.floor(count * 0.99)] : 0;

    const tokensSaved = Math.max(0, this.tokensOriginalTotal - this.tokensCompactedTotal);
    const compactionRatio = this.tokensOriginalTotal > 0 ? tokensSaved / this.tokensOriginalTotal : 0;

    return {
      tokensOriginalTotal: this.tokensOriginalTotal,
      tokensCompactedTotal: this.tokensCompactedTotal,
      tokensCachedTotal: this.tokensCachedTotal,
      tokensSavedTotal: tokensSaved,
      schemaTokensSavedTotal: this.schemaTokensSavedTotal,
      payloadTokensSavedTotal: this.payloadTokensSavedTotal,
      receiptsCompactedCount: this.receiptsCompactedCount,
      toolsListCallsCount: this.toolsListCallsCount,
      sessionsCount: this.sessionsCount,
      computeDollarsSavedTotal: Number(this.computeDollarsSavedTotal.toFixed(4)),
      compactionRatio: Number(compactionRatio.toFixed(4)),
      p50LatencyMs: Number(p50.toFixed(2)),
      p90LatencyMs: Number(p90.toFixed(2)),
      p99LatencyMs: Number(p99.toFixed(2)),
      turnsRecorded: this.totalTurnsRecorded || count,
      modelName: this.modelName,
      costPerMillionUsed: this.defaultCostPerMillion,
      byServer: { ...this.byServer },
      byTool: { ...this.byTool },
      updatedAt: this.updatedAt,
    };
  }

  public toSavingsEquivalents(snapshot = this.getSnapshot()): Array<{
    model: string;
    ratePerMillion: number;
    dollarsSaved: number;
  }> {
    const models = [
      { model: "Claude Sonnet 4 / 3.7", ratePerMillion: 3.0 },
      { model: "Claude Opus 4", ratePerMillion: 15.0 },
      { model: "GPT-4o", ratePerMillion: 2.5 },
      { model: "Gemini 2.5 Pro", ratePerMillion: 1.25 },
    ];
    return models.map((m) => ({
      ...m,
      dollarsSaved: Number(((snapshot.tokensSavedTotal / 1_000_000) * m.ratePerMillion).toFixed(4)),
    }));
  }

  public formatStatsText(catalogStats?: {
    totalSkills: number;
    totalTokenCostEstimate: number;
    zeroStateTokenCost: number;
    savedContextTokensEstimate: number;
    categories: Record<string, number>;
  }): string {
    const s = this.getSnapshot();
    const equivalents = this.toSavingsEquivalents(s);
    const lines: string[] = [
      "",
      "💰 SkillPrism Live $ Savings & FinOps Telemetry",
      "=================================================",
      `  Sessions Wrapped:       ${s.sessionsCount}`,
      `  Turns / List Calls:     ${s.turnsRecorded} (${s.toolsListCallsCount} tools/list)`,
      `  Tokens Presented (Raw): ${s.tokensOriginalTotal.toLocaleString()} tokens`,
      `  Tokens Sent (JIT):      ${s.tokensCompactedTotal.toLocaleString()} tokens`,
      `  Net Tokens Saved:       ${s.tokensSavedTotal.toLocaleString()} tokens (${(s.compactionRatio * 100).toFixed(1)}%)`,
      `    - Schema Bloat Cut:   ${s.schemaTokensSavedTotal.toLocaleString()} tokens`,
      `    - Payload Receipts:   ${s.payloadTokensSavedTotal.toLocaleString()} tokens (${s.receiptsCompactedCount} compacted)`,
      `    - Cache Hits:         ${s.tokensCachedTotal.toLocaleString()} tokens`,
      `  Estimated USD Saved:    $${s.computeDollarsSavedTotal.toFixed(4)} (${s.modelName} @ $${s.costPerMillionUsed}/1M)`,
      "",
      "  Multi-Model Equivalent Savings:",
      ...equivalents.map(
        (e) =>
          `    • ${e.model.padEnd(24)} $${e.dollarsSaved.toFixed(4)} (@ $${e.ratePerMillion}/1M)`,
      ),
    ];

    const topServers = Object.entries(s.byServer)
      .sort((a, b) => b[1].tokensSaved - a[1].tokensSaved)
      .slice(0, 5);
    if (topServers.length > 0) {
      lines.push("", "  Top Wrapped MCP Servers:");
      for (const [name, st] of topServers) {
        lines.push(
          `    • ${name.padEnd(22)} ${st.tokensSaved.toLocaleString()} tokens ($${st.dollarsSaved.toFixed(4)}, ${st.calls} calls)`,
        );
      }
    }

    if (catalogStats) {
      lines.push(
        "",
        "📦 Out-of-Context Catalog:",
        `  Indexed Tools:          ${catalogStats.totalSkills}`,
        `  Monolithic Preload:     ~${catalogStats.totalTokenCostEstimate.toLocaleString()} tokens/turn`,
        `  SkillPrism Zero-State:  ~${catalogStats.zeroStateTokenCost.toLocaleString()} tokens/turn`,
      );
    }

    lines.push("");
    return lines.join("\n");
  }

  public formatStatsMarkdown(catalogStats?: {
    totalSkills: number;
    totalTokenCostEstimate: number;
    zeroStateTokenCost: number;
  }): string {
    const s = this.getSnapshot();
    const equivalents = this.toSavingsEquivalents(s);
    const rows = [
      "| Metric | Value |",
      "| :--- | ---: |",
      `| Wrapped Sessions | ${s.sessionsCount} |`,
      `| Recorded Turns (incl. \`tools/list\`) | ${s.turnsRecorded} (${s.toolsListCallsCount}) |`,
      `| Raw Context Tokens Presented | ${s.tokensOriginalTotal.toLocaleString()} |`,
      `| Compacted Tokens Sent | ${s.tokensCompactedTotal.toLocaleString()} |`,
      `| **Net Tokens Saved** | **${s.tokensSavedTotal.toLocaleString()} (${(s.compactionRatio * 100).toFixed(1)}%)** |`,
      `| Schema Pruning Savings | ${s.schemaTokensSavedTotal.toLocaleString()} |`,
      `| Payload Compaction Savings | ${s.payloadTokensSavedTotal.toLocaleString()} (${s.receiptsCompactedCount} receipts) |`,
      `| **Estimated USD Saved (${s.modelName})** | **$${s.computeDollarsSavedTotal.toFixed(4)}** |`,
    ];

    if (catalogStats) {
      rows.push(`| Indexed Out-of-Context Tools | ${catalogStats.totalSkills} |`);
    }

    const eqLines = equivalents.map(
      (e) => `- **${e.model}** (\`$${e.ratePerMillion}/1M\`): \`$${e.dollarsSaved.toFixed(4)}\``,
    );

    return [
      "### 💎 SkillPrism Live FinOps Savings Receipt",
      "",
      ...rows,
      "",
      "**Model Pricing Equivalents:**",
      ...eqLines,
      "",
      `> Telemetry updated \`${s.updatedAt}\` · Run \`npx -y @ritualdev-lab/skillprism wrap --ide all\` to wrap MCP servers in 1 command.`,
      "",
    ].join("\n");
  }

  /**
   * Generates standard Prometheus exposition format text
   */
  public toPrometheusMetrics(): string {
    const s = this.getSnapshot();
    const lines = [
      "# HELP skillprism_tokens_original_total Total uncompacted prompt tokens presented to tools",
      "# TYPE skillprism_tokens_original_total counter",
      `skillprism_tokens_original_total ${s.tokensOriginalTotal}`,
      "",
      "# HELP skillprism_tokens_compacted_total Total prompt tokens sent after JIT semantic pruning",
      "# TYPE skillprism_tokens_compacted_total counter",
      `skillprism_tokens_compacted_total ${s.tokensCompactedTotal}`,
      "",
      "# HELP skillprism_tokens_cached_total Total tokens served from native prompt cache",
      "# TYPE skillprism_tokens_cached_total counter",
      `skillprism_tokens_cached_total ${s.tokensCachedTotal}`,
      "",
      "# HELP skillprism_tokens_saved_total Total tokens prevented from entering context",
      "# TYPE skillprism_tokens_saved_total counter",
      `skillprism_tokens_saved_total ${s.tokensSavedTotal}`,
      "",
      "# HELP skillprism_compute_dollars_saved_total Cumulative USD savings from prompt compaction",
      "# TYPE skillprism_compute_dollars_saved_total counter",
      `skillprism_compute_dollars_saved_total ${s.computeDollarsSavedTotal}`,
      "",
      "# HELP skillprism_compaction_ratio Ratio of compacted tokens saved (0.0 to 1.0)",
      "# TYPE skillprism_compaction_ratio gauge",
      `skillprism_compaction_ratio ${s.compactionRatio}`,
      "",
      "# HELP skillprism_latency_p99_ms P99 semantic routing and cache lookup latency in ms",
      "# TYPE skillprism_latency_p99_ms gauge",
      `skillprism_latency_p99_ms ${s.p99LatencyMs}`,
    ];

    return `${lines.join("\n")}\n`;
  }

  /**
   * Generates OpenTelemetry OTLP JSON export payload
   */
  public toOtlpJson(): Record<string, unknown> {
    const s = this.getSnapshot();
    return {
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "skillprism-finops" } },
              { key: "deployment.environment", value: { stringValue: "production" } },
            ],
          },
          scopeMetrics: [
            {
              scope: { name: "skillprism.finops" },
              metrics: [
                {
                  name: "skillprism.tokens.saved",
                  unit: "tokens",
                  sum: { dataPoints: [{ asInt: s.tokensSavedTotal }] },
                },
                {
                  name: "skillprism.dollars.saved",
                  unit: "USD",
                  sum: { dataPoints: [{ asDouble: s.computeDollarsSavedTotal }] },
                },
                {
                  name: "skillprism.compaction.ratio",
                  unit: "1",
                  gauge: { dataPoints: [{ asDouble: s.compactionRatio }] },
                },
                {
                  name: "skillprism.latency.p99",
                  unit: "ms",
                  gauge: { dataPoints: [{ asDouble: s.p99LatencyMs }] },
                },
              ],
            },
          ],
        },
      ],
    };
  }
}
