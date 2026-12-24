import { ContextCompactor, type SemanticReceipt } from "./compactor.js";
import type { FederatedSkillRegistry } from "./federation.js";
import { FinOpsMetricsExporter } from "./finops-exporter.js";
import type { JitHarness } from "./harness.js";
import type { SkillIndex } from "./index-store.js";
import { type TaintViolation, ToolCallTaintTracker } from "./taint-tracker.js";
import type { TwoTierCache } from "./two-tier-cache.js";
import type { UpstreamManager } from "./upstream.js";
import { SKILLPRISM_VERSION } from "./version.js";

export interface TaintAuditEvent {
  direction: "argument" | "response";
  toolName: string;
  actionTaken: "blocked" | "sanitized";
  violations: TaintViolation[];
  timestamp: string;
}

export interface TaintGuardPolicy {
  enabled?: boolean;
  argumentAction?: "block" | "sanitize";
  responseAction?: "sanitize" | "block";
  webhookUrl?: string;
  onViolation?: (event: TaintAuditEvent) => void;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: any;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: any;
}

export type NotificationListener = (notification: JsonRpcNotification) => void;

export type ToolExecutionHandler = (name: string, args: Record<string, any>) => Promise<any>;

/**
 * Normalizes any parameter definition or schema into a strict, standard
 * Model Context Protocol (MCP) JSON Schema object.
 */
export function toMcpInputSchema(parameters: any): {
  type: "object";
  properties: Record<string, any>;
  required?: string[];
  [key: string]: any;
} {
  if (!parameters) {
    return {
      type: "object",
      properties: {},
    };
  }

  // If already an object schema
  if (typeof parameters === "object" && !Array.isArray(parameters)) {
    const { type: _type, properties = {}, required, ...rest } = parameters;
    return {
      type: "object",
      properties: typeof properties === "object" && !Array.isArray(properties) ? properties : {},
      ...(Array.isArray(required) && required.length > 0 ? { required } : {}),
      ...rest,
    };
  }

  // If parameters is an array of parameter descriptors (e.g. SkillParameter[])
  if (Array.isArray(parameters)) {
    const properties: Record<string, any> = {};
    const required: string[] = [];

    for (const p of parameters) {
      if (!p || typeof p !== "object") continue;
      const paramName = p.name || p.id;
      if (!paramName) continue;

      properties[paramName] = {
        type: p.type || "string",
        ...(p.description ? { description: p.description } : {}),
        ...(p.default !== undefined ? { default: p.default } : {}),
        ...(Array.isArray(p.enum) ? { enum: p.enum } : {}),
        ...(p.items ? { items: p.items } : {}),
        ...(p.properties ? { properties: p.properties } : {}),
      };
      if (p.required) {
        required.push(paramName);
      }
    }

    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  return {
    type: "object",
    properties: {},
  };
}

/**
 * McpProtocolInterceptor
 * Transparent JSON-RPC proxy sitting between the LLM client (Claude Code, Cursor, Windsurf)
 * and upstream tool executors / real MCP servers.
 */
export class McpProtocolInterceptor {
  private harness: JitHarness;
  private index: SkillIndex;
  private compactor: ContextCompactor;
  private upstreamExecutor?: ToolExecutionHandler;
  private upstreamManager?: UpstreamManager;
  private simulationMode = false;

  private clientPermissions: Set<string> = new Set(["*"]);
  private notificationListeners: NotificationListener[] = [];
  private unsubscribeHarness?: () => void;
  private autoStepTurns = true;
  private metricsExporter: FinOpsMetricsExporter = new FinOpsMetricsExporter();
  private cache?: TwoTierCache<any>;
  private federationRegistry?: FederatedSkillRegistry;
  private taintGuardPolicy: Required<
    Pick<TaintGuardPolicy, "enabled" | "argumentAction" | "responseAction">
  > &
    Omit<TaintGuardPolicy, "enabled" | "argumentAction" | "responseAction"> = {
    enabled: true,
    argumentAction: "block",
    responseAction: "sanitize",
  };
  private taintListeners: Array<(event: TaintAuditEvent) => void> = [];
  private taintAuditLog: TaintAuditEvent[] = [];

  constructor(
    harness: JitHarness,
    index: SkillIndex,
    upstreamExecutor?: ToolExecutionHandler,
    compactor?: ContextCompactor,
    initialPermissions: string[] = ["*"],
    simulationMode = false,
  ) {
    this.harness = harness;
    this.index = index;
    this.upstreamExecutor = upstreamExecutor;
    this.compactor = compactor || new ContextCompactor();
    this.clientPermissions = new Set(initialPermissions);
    this.simulationMode = simulationMode;

    // Automatically emit notifications/tools/list_changed whenever harness activates or prunes tools
    this.unsubscribeHarness = this.harness.onToolsChanged(() => {
      this.notifyToolsListChanged();
    });
  }

  /**
   * Subscribe to outgoing MCP JSON-RPC notifications (e.g. notifications/tools/list_changed)
   */
  public onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.push(listener);
    return () => {
      this.notificationListeners = this.notificationListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Dispatches an outgoing MCP notification to all registered transport streams
   */
  public emitNotification(method: string, params: any = {}): void {
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    for (const listener of this.notificationListeners) {
      try {
        listener(notification);
      } catch {
        // Guard against listener failure
      }
    }
  }

  /**
   * Dispatches notifications/tools/list_changed according to Model Context Protocol specification
   */
  public notifyToolsListChanged(): void {
    this.emitNotification("notifications/tools/list_changed", {});
  }

  /**
   * Dispatches notifications/prompts/list_changed according to Model Context Protocol specification
   */
  public notifyPromptsListChanged(): void {
    this.emitNotification("notifications/prompts/list_changed", {});
  }

  /**
   * Dispatches notifications/resources/list_changed according to Model Context Protocol specification
   */
  public notifyResourcesListChanged(): void {
    this.emitNotification("notifications/resources/list_changed", {});
  }

  public setGrantedPermissions(permissions: string[]): void {
    this.clientPermissions = new Set(permissions);
  }

  public getCompactor(): ContextCompactor {
    return this.compactor;
  }

  public getHarness(): JitHarness {
    return this.harness;
  }

  public setAutoStepTurns(enabled: boolean): void {
    this.autoStepTurns = enabled;
  }

  public isAutoStepTurns(): boolean {
    return this.autoStepTurns;
  }

  /**
   * Set or update upstream tool execution handler
   */
  public setUpstreamExecutor(executor: ToolExecutionHandler): void {
    this.upstreamExecutor = executor;
  }

  public getUpstreamExecutor(): ToolExecutionHandler | undefined {
    return this.upstreamExecutor;
  }

  /**
   * Set or update upstream MCP server manager
   */
  public setUpstreamManager(manager: UpstreamManager): void {
    this.upstreamManager = manager;
  }

  public getUpstreamManager(): UpstreamManager | undefined {
    return this.upstreamManager;
  }

  /**
   * Set whether mock simulation mode is allowed when no upstream executor is connected
   */
  public setSimulationMode(enabled: boolean): void {
    this.simulationMode = enabled;
  }

  public isSimulationMode(): boolean {
    return this.simulationMode;
  }

  public setMetricsExporter(exporter: FinOpsMetricsExporter): void {
    this.metricsExporter = exporter;
  }

  public getMetricsExporter(): FinOpsMetricsExporter {
    return this.metricsExporter;
  }

  public setCache(cache: TwoTierCache<any>): void {
    this.cache = cache;
    this.harness.setCache(cache);
  }

  public getCache(): TwoTierCache<any> | undefined {
    return this.cache;
  }

  public setFederationRegistry(registry: FederatedSkillRegistry): void {
    this.federationRegistry = registry;
    this.harness.setFederationRegistry(registry);
  }

  public getFederationRegistry(): FederatedSkillRegistry | undefined {
    return this.federationRegistry;
  }

  public setTaintGuardPolicy(policy: TaintGuardPolicy): void {
    this.taintGuardPolicy = {
      enabled: policy.enabled ?? this.taintGuardPolicy.enabled,
      argumentAction: policy.argumentAction ?? this.taintGuardPolicy.argumentAction,
      responseAction: policy.responseAction ?? this.taintGuardPolicy.responseAction,
      webhookUrl: policy.webhookUrl ?? this.taintGuardPolicy.webhookUrl,
      onViolation: policy.onViolation ?? this.taintGuardPolicy.onViolation,
    };
  }

  public getTaintGuardPolicy(): TaintGuardPolicy {
    return { ...this.taintGuardPolicy };
  }

  public onTaintViolation(listener: (event: TaintAuditEvent) => void): () => void {
    this.taintListeners.push(listener);
    return () => {
      this.taintListeners = this.taintListeners.filter((l) => l !== listener);
    };
  }

  public getTaintAuditLog(): TaintAuditEvent[] {
    return [...this.taintAuditLog];
  }

  private emitTaintEvent(event: TaintAuditEvent): void {
    this.taintAuditLog.push(event);
    if (this.taintAuditLog.length > 500) {
      this.taintAuditLog.shift();
    }
    if (this.taintGuardPolicy.onViolation) {
      try {
        this.taintGuardPolicy.onViolation(event);
      } catch {
        // Ignore callback errors
      }
    }
    for (const listener of this.taintListeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors
      }
    }
    if (this.taintGuardPolicy.webhookUrl) {
      fetch(this.taintGuardPolicy.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      }).catch(() => {
        // Non-blocking SIEM/webhook alert delivery
      });
    }
  }

  private formatToolResult(
    id: string | number,
    toolName: string,
    rawOutput: any,
  ): { response: JsonRpcResponse; receipts: SemanticReceipt[]; tokensSaved: number } {
    // If output is already in standard MCP result format ({ content: [...], isError?: boolean })
    if (
      rawOutput &&
      typeof rawOutput === "object" &&
      (Array.isArray(rawOutput.content) || rawOutput.isError !== undefined)
    ) {
      const content = Array.isArray(rawOutput.content)
        ? rawOutput.content
        : rawOutput.isError
          ? [{ type: "text", text: "Upstream tool reported an error" }]
          : [];

      const { result, receipts } = this.compactor.compactMcpResult(toolName, {
        ...rawOutput,
        content,
      });
      const tokensSaved = receipts.reduce((sum, r) => sum + r.tokensSaved, 0);

      return {
        response: {
          jsonrpc: "2.0",
          id,
          result,
        },
        receipts,
        tokensSaved,
      };
    }

    const { output, receipt } = this.compactor.compact(toolName, rawOutput);
    const receipts = receipt ? [receipt] : [];
    const tokensSaved = receipt?.tokensSaved ?? 0;

    return {
      response: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: typeof output === "string" ? output : JSON.stringify(output, null, 2),
            },
          ],
        },
      },
      receipts,
      tokensSaved,
    };
  }

  private async processToolExecutionOutput(
    id: string | number,
    toolName: string,
    rawOutput: any,
    startTimeMs: number,
  ): Promise<JsonRpcResponse> {
    let processedOutput = rawOutput;
    let taintViolations: TaintViolation[] = [];

    if (this.taintGuardPolicy.enabled) {
      const resScan = ToolCallTaintTracker.scanValue(rawOutput);
      if (!resScan.safe) {
        taintViolations = resScan.violations;
        const actionTaken =
          this.taintGuardPolicy.responseAction === "block" ? "blocked" : "sanitized";
        this.emitTaintEvent({
          direction: "response",
          toolName,
          actionTaken,
          violations: taintViolations,
          timestamp: new Date().toISOString(),
        });

        if (this.taintGuardPolicy.responseAction === "block") {
          if (this.autoStepTurns) this.harness.stepTurn();
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32004,
              message: `Taint Guard Block: Tool response from '${toolName}' contained unsafe payload (${taintViolations.map((v) => v.code).join(", ")}).`,
              data: { violations: taintViolations },
            },
          };
        }
        processedOutput = resScan.sanitized;
      }
    }

    const { response, receipts, tokensSaved } = this.formatToolResult(
      id,
      toolName,
      processedOutput,
    );

    if (taintViolations.length > 0 && response.result && typeof response.result === "object") {
      response.result._meta = {
        ...(response.result._meta || {}),
        taintFlagged: true,
        violations: taintViolations,
      };
    }

    // Mirror compacted receipt payloads to TwoTierCache (L1 + L2 Redis Sentinel) and Federation
    for (const r of receipts) {
      if (this.cache) {
        const inspected = this.compactor.inspectReceipt(r.ref);
        if (inspected.success) {
          await this.cache.set(`receipt:${r.ref}`, inspected.data, 1800);
        }
      }
      if (this.federationRegistry) {
        await this.federationRegistry.shareReceipt(r);
      }
    }

    // Record FinOps metrics & Federation benchmark
    const latencyMs = Math.max(0.01, performance.now() - startTimeMs);
    const rawStr =
      typeof processedOutput === "string" ? processedOutput : JSON.stringify(processedOutput ?? "");
    const rawPayloadTokens = Math.max(1, Math.ceil(Buffer.byteLength(rawStr, "utf8") / 3.8));
    const compactedPayloadTokens = Math.max(1, rawPayloadTokens - tokensSaved);
    const indexSchemaTokens = this.index.getStats().savedContextTokensEstimate;
    const activeSchemaTokens = Math.min(
      indexSchemaTokens,
      Math.ceil(Buffer.byteLength(JSON.stringify(this.harness.getActiveTools()), "utf8") / 3.8),
    );
    const originalTokens = rawPayloadTokens + indexSchemaTokens;
    const compactedTokens = Math.min(originalTokens, compactedPayloadTokens + activeSchemaTokens);

    const skillMeta = this.index.get(toolName);
    this.metricsExporter.recordTurn({
      originalTokens,
      compactedTokens,
      cachedTokens: 0,
      latencyMs,
      toolName,
      serverName: skillMeta?.sourceServer,
      schemaTokensSaved: Math.max(0, indexSchemaTokens - activeSchemaTokens),
      payloadTokensSaved: tokensSaved,
      receiptsCreated: receipts.length,
    });
    this.metricsExporter.flushToDisk();

    if (this.federationRegistry) {
      await this.federationRegistry.recordBenchmark(
        toolName,
        latencyMs,
        !response.result?.isError,
        tokensSaved,
      );
    }

    if (this.autoStepTurns) this.harness.stepTurn();
    return response;
  }

  /**
   * Process an incoming MCP / JSON-RPC message
   */
  public async handleMessage(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const { id, method, params } = message;

    try {
      // 0. Handle MCP ping
      if (method === "ping") {
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {},
        };
      }

      // Handle notifications (no response required or empty result)
      if (
        method.startsWith("notifications/") ||
        method === "initialized" ||
        method === "$/cancelRequest"
      ) {
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {},
        };
      }

      // 1. Handshake / Initialize protocol pass-through
      if (method === "initialize") {
        const clientProto = params?.protocolVersion || "2024-11-05";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: {
              tools: { listChanged: true },
              prompts: { listChanged: true },
              resources: { listChanged: true, subscribe: true },
            },
            serverInfo: {
              name: "SkillPrism Progressive JIT Gateway",
              version: SKILLPRISM_VERSION,
            },
          },
        };
      }

      // 2. Intercept tools/list: Return only JIT meta-tools + actively loaded tools with valid JSON Schema
      if (method === "tools/list") {
        const listStartMs = performance.now();
        const activeTools = this.harness.getActiveTools();
        const mcpFormattedTools = activeTools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: toMcpInputSchema((t as any).inputSchema || t.parameters),
        }));

        const catalogStats = this.index.getStats();
        const presentedSchemaTokens = Math.max(
          1,
          Math.ceil(Buffer.byteLength(JSON.stringify(mcpFormattedTools), "utf8") / 3.8),
        );
        const fullCatalogTokens = Math.max(
          presentedSchemaTokens,
          catalogStats.totalTokenCostEstimate,
        );
        this.metricsExporter.recordToolsListSavings(
          fullCatalogTokens,
          presentedSchemaTokens,
          Math.max(0.05, performance.now() - listStartMs),
        );
        this.metricsExporter.flushToDisk();

        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: mcpFormattedTools,
          },
        };
      }

      // 3. Intercept tools/call: Route meta-tools or execute target skill
      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};

        if (!toolName) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: 'name' is required for tools/call",
            },
          };
        }

        // Meta-tool 1: search_skills
        if (toolName === "search_skills") {
          const result = await this.harness.handleMetaToolCall("search_skills", toolArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result.data, null, 2),
                },
              ],
            },
          };
        }

        // Meta-tool 2: load_skill
        if (toolName === "load_skill") {
          const result = await this.harness.handleMetaToolCall("load_skill", toolArgs);
          if (result.status === "error") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: result.error || "Failed to load skill" }],
              },
            };
          }

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result.data, null, 2),
                },
              ],
            },
          };
        }

        // Meta-tool 3: inspect_receipt
        if (toolName === "inspect_receipt") {
          const ref = toolArgs.ref;
          const queryPath = toolArgs.path;
          let inspected: { success: boolean; data?: any; error?: string; source?: string } =
            this.compactor.inspectReceipt(ref, queryPath);

          if (!inspected.success && this.cache && ref) {
            const cachedPayload = await this.cache.get(`receipt:${ref}`);
            if (cachedPayload !== null) {
              const resolved = queryPath
                ? resolveReceiptSubpath(cachedPayload, queryPath)
                : cachedPayload;
              inspected = { success: true, data: resolved, source: "two-tier-cache" };
            }
          }

          if (!inspected.success && this.federationRegistry && ref) {
            const sharedReceipt = this.federationRegistry.getSharedReceipt(ref);
            if (sharedReceipt) {
              const resolved = queryPath
                ? resolveReceiptSubpath(sharedReceipt, queryPath)
                : sharedReceipt;
              inspected = { success: true, data: resolved, source: "federated-registry" };
            }
          }

          if (
            inspected.success &&
            (inspected.source === "two-tier-cache" || inspected.source === "federated-registry")
          ) {
            const approxTokens = Math.max(
              1,
              Math.ceil(Buffer.byteLength(JSON.stringify(inspected.data ?? ""), "utf8") / 3.8),
            );
            this.metricsExporter.recordCacheHit("inspect_receipt", approxTokens);
            this.metricsExporter.flushToDisk();
          }

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(inspected, null, 2),
                },
              ],
            },
          };
        }

        // Target Activated Skill Execution
        const skill = this.index.get(toolName);
        if (!skill) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Tool '${toolName}' not found in registry. Use 'search_skills' to discover available tools.`,
            },
          };
        }

        // Enforce Progressive Disclosure: Skill MUST be actively loaded via load_skill
        if (!this.harness.isSkillActive(toolName)) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32002,
              message: `JIT Gate Block: Tool '${toolName}' is indexed out-of-context but has not been activated. Call 'load_skill({ skill_id: "${toolName}" })' first before calling this tool.`,
            },
          };
        }

        // Enforce Server-Side Configured Permissions (Not self-granted from client params)
        if (skill.permissions && skill.permissions.length > 0) {
          const hasWildcard = this.clientPermissions.has("*");
          const missing = skill.permissions.filter(
            (p) => !hasWildcard && !this.clientPermissions.has(p),
          );
          if (missing.length > 0) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32003,
                message: `Permission Denied: Execution of '${toolName}' requires server-granted permissions [${missing.join(", ")}].`,
              },
            };
          }
        }

        // Touch active skill sliding window if calling an active tool
        this.harness.touchSkill(toolName);

        // Bidirectional Taint Guard: inspect incoming tool arguments before execution
        let effectiveArgs = toolArgs;
        if (this.taintGuardPolicy.enabled) {
          const argScan = ToolCallTaintTracker.scanValue(toolArgs);
          if (!argScan.safe) {
            const actionTaken =
              this.taintGuardPolicy.argumentAction === "sanitize" ? "sanitized" : "blocked";
            this.emitTaintEvent({
              direction: "argument",
              toolName,
              actionTaken,
              violations: argScan.violations,
              timestamp: new Date().toISOString(),
            });

            if (this.taintGuardPolicy.argumentAction === "sanitize") {
              effectiveArgs = (argScan.sanitized as Record<string, any>) || {};
            } else {
              return {
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32004,
                  message: `Taint Guard Block: Tool arguments for '${toolName}' contain unsafe payload (${argScan.violations.map((v) => v.code).join(", ")}).`,
                  data: { violations: argScan.violations },
                },
              };
            }
          }
        }

        const execStartMs = performance.now();

        // 1. Direct Upstream Executor
        if (this.upstreamExecutor) {
          try {
            const rawOutput = await this.upstreamExecutor(toolName, effectiveArgs);
            return await this.processToolExecutionOutput(id, toolName, rawOutput, execStartMs);
          } catch (execErr: any) {
            const latencyMs = Math.max(0.01, performance.now() - execStartMs);
            if (this.federationRegistry) {
              await this.federationRegistry.recordBenchmark(toolName, latencyMs, false, 0);
            }
            if (this.autoStepTurns) this.harness.stepTurn();
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Upstream tool execution error: ${execErr.message || String(execErr)}`,
                  },
                ],
              },
            };
          }
        }

        // 2. Upstream MCP Server via UpstreamManager
        if (this.upstreamManager?.hasTool(toolName)) {
          try {
            const upstreamResult = await this.upstreamManager.callTool(
              toolName,
              effectiveArgs,
              skill.sourceServer,
            );
            return await this.processToolExecutionOutput(id, toolName, upstreamResult, execStartMs);
          } catch (upstreamErr: any) {
            const latencyMs = Math.max(0.01, performance.now() - execStartMs);
            if (this.federationRegistry) {
              await this.federationRegistry.recordBenchmark(toolName, latencyMs, false, 0);
            }
            if (this.autoStepTurns) this.harness.stepTurn();
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Upstream MCP server error: ${upstreamErr.message || String(upstreamErr)}`,
                  },
                ],
              },
            };
          }
        }

        // 3. Fallback: Simulation mode explicitly opted in via --dry-run-simulation
        if (this.simulationMode) {
          if (this.autoStepTurns) this.harness.stepTurn();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      status: "simulated",
                      dryRun: true,
                      skill: toolName,
                      inputs: effectiveArgs,
                      timestamp: new Date().toISOString(),
                      notice:
                        "Simulated execution (--dry-run-simulation is enabled). No upstream server was invoked.",
                    },
                    null,
                    2,
                  ),
                },
              ],
            },
          };
        }

        // 4. Default Fail-Closed: Never fake execution silently!
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: `Tool execution failed: No upstream executor or MCP server connected for tool '${toolName}'. Pass --dry-run-simulation if you intend to mock tool execution.`,
          },
        };
      }

      // 4. Intercept prompts/list: Progressive disclosure of MCP Prompts
      if (method === "prompts/list") {
        const prompts = this.index.listPrompts().map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments,
        }));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            prompts,
          },
        };
      }

      // 5. Intercept prompts/get: Fetch and populate prompt template
      if (method === "prompts/get") {
        const promptName = params?.name;
        const promptArgs = params?.arguments || {};
        const prompt = this.index.getPrompt(promptName);
        if (!prompt) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Prompt '${promptName}' not found in registry`,
            },
          };
        }

        let messages: any[] = [];
        if (prompt.handler) {
          const handlerRes = await prompt.handler(promptArgs);
          messages = Array.isArray(handlerRes?.messages)
            ? handlerRes.messages
            : [{ role: "user", content: { type: "text", text: String(handlerRes) } }];
        } else {
          messages = [
            {
              role: "user",
              content: {
                type: "text",
                text: prompt.description || `Prompt: ${promptName}`,
              },
            },
          ];
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: prompt.description,
            messages,
          },
        };
      }

      // 6. Intercept resources/list: Progressive disclosure of MCP Resources
      if (method === "resources/list") {
        const resources = this.index.listResources().map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources,
          },
        };
      }

      // 7. Intercept resources/read: Fetch raw resource payload
      if (method === "resources/read") {
        const uri = params?.uri;
        const resource = this.index.getResource(uri);
        if (!resource) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Resource '${uri}' not found in registry`,
            },
          };
        }

        let contents: any[] = [];
        if (resource.handler) {
          const resOutput = await resource.handler();
          contents = Array.isArray(resOutput?.contents)
            ? resOutput.contents
            : [
                {
                  uri,
                  mimeType: resource.mimeType || "text/plain",
                  text: typeof resOutput === "string" ? resOutput : JSON.stringify(resOutput),
                },
              ];
        } else {
          contents = [
            {
              uri,
              mimeType: resource.mimeType || "text/plain",
              text: resource.text || "",
              ...(resource.blob ? { blob: resource.blob } : {}),
            },
          ];
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents,
          },
        };
      }

      // 8. Intercept resources/templates/list
      if (method === "resources/templates/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resourceTemplates: [],
          },
        };
      }

      // Default unrecognized method error
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method '${method}' not found`,
        },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err.message || "Internal JSON-RPC interceptor error",
        },
      };
    }
  }
}

function resolveReceiptSubpath(obj: any, queryPath: string): any {
  const keys = queryPath
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let current = obj;
  for (const key of keys) {
    if (current === undefined || current === null) break;
    if (Array.isArray(current) && (key === "count" || key === "total")) {
      current = current.length;
    } else {
      current = current[key];
    }
  }
  return current;
}
