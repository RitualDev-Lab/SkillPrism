import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import * as readline from "node:readline";
import type { FederatedSkillRegistry } from "./federation.js";
import type { FinOpsMetricsExporter } from "./finops-exporter.js";
import { JitHarness } from "./harness.js";
import {
  type JsonRpcNotification,
  McpProtocolInterceptor,
  type TaintGuardPolicy,
} from "./interceptor.js";
import { type RedisSentinelClusterConfig, RedisSentinelRoutingClient } from "./redis-sentinel.js";
import { TwoTierCache } from "./two-tier-cache.js";
import { SKILLPRISM_VERSION } from "./version.js";

export interface ProxyServerOptions {
  port?: number;
  host?: string;
  authToken?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  maxBodySizeBytes?: number;
  enableSessionIsolation?: boolean;
  metricsExporter?: FinOpsMetricsExporter;
  cache?: TwoTierCache<any>;
  redisSentinel?: RedisSentinelRoutingClient;
  redisSentinelConfig?: RedisSentinelClusterConfig;
  federationRegistry?: FederatedSkillRegistry;
  taintGuard?: TaintGuardPolicy;
}

function constantTimeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  const maxLen = Math.max(providedBuf.length, expectedBuf.length, 1);
  const paddedProvided = Buffer.alloc(maxLen);
  const paddedExpected = Buffer.alloc(maxLen);
  providedBuf.copy(paddedProvided);
  expectedBuf.copy(paddedExpected);
  return timingSafeEqual(paddedProvided, paddedExpected) && providedBuf.length === expectedBuf.length;
}

function extractHeaderToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.trim().length > 0) {
    const trimmed = authHeader.trim();
    if (/^Bearer\s+/i.test(trimmed)) {
      return trimmed.replace(/^Bearer\s+/i, "").trim();
    }
    return trimmed;
  }

  const apiKeyHeader = req.headers["x-api-key"];
  if (typeof apiKeyHeader === "string" && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }
  if (Array.isArray(apiKeyHeader) && apiKeyHeader[0]) {
    return apiKeyHeader[0].trim();
  }

  return undefined;
}

interface SseClient {
  res: ServerResponse;
  sessionId?: string;
}

interface SessionRecord {
  interceptor: McpProtocolInterceptor;
  lastActiveMs: number;
}

/**
 * SkillPrismProxyServer
 * Provides real stdio and HTTP/SSE JSON-RPC transport layers for SkillPrism
 * to act as a transparent MCP server for Claude Code, Cursor, Windsurf, and Antigravity.
 * Includes HTTP Bearer Authentication, CORS Origin controls, Request Size Limiting,
 * Session Isolation, and real-time `notifications/tools/list_changed` dispatch.
 */
export class SkillPrismProxyServer {
  private interceptor: McpProtocolInterceptor;
  private httpServer?: ReturnType<typeof createServer>;
  private sseClients: Set<SseClient> = new Set();
  private unsubscribeNotifications?: () => void;
  private activeRl?: readline.Interface;
  private sweepTimer?: NodeJS.Timeout;

  // Multi-tenant / Session Isolation registry
  private sessions: Map<string, SessionRecord> = new Map();
  private sessionIsolationEnabled = false;
  private authToken?: string;
  private allowedOrigins?: string[];
  private allowedHosts?: string[];
  private boundHost = "127.0.0.1";
  private boundPort = 0;
  private maxBodySizeBytes = 2 * 1024 * 1024; // 2MB default limit
  private redisSentinel?: RedisSentinelRoutingClient;

  constructor(interceptor: McpProtocolInterceptor) {
    this.interceptor = interceptor;

    // Listen to global outgoing MCP notifications (e.g. notifications/tools/list_changed)
    this.unsubscribeNotifications = this.interceptor.onNotification(
      (notification: JsonRpcNotification) => {
        this.broadcastSseNotification(notification);
      },
    );
  }

  /**
   * Broadcast an outgoing notification to connected SSE clients.
   * If targetSessionId is specified, sends to clients tied to that session or global listeners.
   */
  private broadcastSseNotification(
    notification: JsonRpcNotification,
    targetSessionId?: string,
  ): void {
    const payload = `event: message\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const client of this.sseClients) {
      if (!targetSessionId || !client.sessionId || client.sessionId === targetSessionId) {
        try {
          client.res.write(payload);
        } catch {
          this.sseClients.delete(client);
        }
      }
    }
  }

  /**
   * Look up or lazily instantiate an isolated interceptor/harness for a given session ID
   */
  public getOrCreateSessionInterceptor(sessionId: string): McpProtocolInterceptor {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.lastActiveMs = Date.now();
      return existing.interceptor;
    }

    const masterHarness = this.interceptor.getHarness();
    const sessionHarness = new JitHarness(
      masterHarness.getIndex(),
      masterHarness.getDefaultTtlTurns(),
      masterHarness.getDefaultIdleTtlMs(),
    );

    const sessionInterceptor = new McpProtocolInterceptor(
      sessionHarness,
      masterHarness.getIndex(),
      this.interceptor.getUpstreamExecutor(),
      this.interceptor.getCompactor(),
      ["*"],
      this.interceptor.isSimulationMode(),
    );

    const upstreamMgr = this.interceptor.getUpstreamManager();
    if (upstreamMgr) {
      sessionInterceptor.setUpstreamManager(upstreamMgr);
    }
    sessionInterceptor.setAutoStepTurns(this.interceptor.isAutoStepTurns());
    sessionInterceptor.setMetricsExporter(this.interceptor.getMetricsExporter());
    sessionInterceptor.setTaintGuardPolicy(this.interceptor.getTaintGuardPolicy());
    const sharedCache = this.interceptor.getCache();
    if (sharedCache) {
      sessionInterceptor.setCache(sharedCache);
    }
    const sharedFederation = this.interceptor.getFederationRegistry();
    if (sharedFederation) {
      sessionInterceptor.setFederationRegistry(sharedFederation);
    }

    // Forward session notifications
    sessionInterceptor.onNotification((notification) => {
      this.broadcastSseNotification(notification, sessionId);
    });

    this.sessions.set(sessionId, {
      interceptor: sessionInterceptor,
      lastActiveMs: Date.now(),
    });

    return sessionInterceptor;
  }

  public getSessionCount(): number {
    return this.sessions.size;
  }

  public getSessionInterceptor(sessionId: string): McpProtocolInterceptor | undefined {
    return this.sessions.get(sessionId)?.interceptor;
  }

  public getMetricsExporter(): FinOpsMetricsExporter {
    return this.interceptor.getMetricsExporter();
  }

  public getCache(): TwoTierCache<any> | undefined {
    return this.interceptor.getCache();
  }

  public getRedisSentinel(): RedisSentinelRoutingClient | undefined {
    return this.redisSentinel;
  }

  public getFederationRegistry(): FederatedSkillRegistry | undefined {
    return this.interceptor.getFederationRegistry();
  }

  /**
   * Start stdio JSON-RPC loop (Standard transport for Claude Desktop / Claude Code)
   */
  public startStdio(
    inputStream: NodeJS.ReadableStream = process.stdin,
    outputStream: NodeJS.WritableStream = process.stdout,
  ): void {
    this.interceptor.onNotification((notification: JsonRpcNotification) => {
      try {
        outputStream.write(`${JSON.stringify(notification)}\n`);
      } catch {
        // Output stream closed
      }
    });

    const rl = readline.createInterface({
      input: inputStream,
      output: outputStream,
      terminal: false,
    });
    this.activeRl = rl;

    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      try {
        const parsed = JSON.parse(trimmed);
        const response = await this.interceptor.handleMessage(parsed);
        if (parsed.id !== undefined && parsed.id !== null) {
          outputStream.write(`${JSON.stringify(response)}\n`);
        }
      } catch (err: any) {
        outputStream.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: "Parse error",
              data: err.message,
            },
          })}\n`,
        );
      }
    });

    rl.on("close", () => {
      this.interceptor.getMetricsExporter().flushToDisk();
    });

    if (inputStream === process.stdin) {
      process.stderr.write("[SkillPrism] Stdio MCP Proxy listening on stdin/stdout\n");
    }
  }

  private isLoopbackHost(host: string): boolean {
    const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
  }

  private extractHostnameFromHeader(hostHeader: string | undefined): string {
    if (!hostHeader) return "";
    const trimmed = hostHeader.trim().toLowerCase();
    if (trimmed.startsWith("[")) {
      const endBracket = trimmed.indexOf("]");
      return endBracket === -1 ? trimmed : trimmed.slice(0, endBracket + 1);
    }
    const colonIdx = trimmed.indexOf(":");
    return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  }

  private isAllowedOrigin(origin: string): string | null {
    const clean = origin.trim();
    if (!clean || clean === "null") return null;

    if (this.allowedOrigins && this.allowedOrigins.length > 0) {
      if (this.allowedOrigins.includes("*")) {
        // Explicit wildcard opt-in only matches explicit non-null HTTP/HTTPS origins
        if (/^https?:\/\/[^/\s]+$/i.test(clean)) {
          return clean;
        }
        return null;
      }
      return this.allowedOrigins.includes(clean) ? clean : null;
    }

    return null;
  }

  /**
   * Returns the active HTTP authentication token (auto-generated CSPRNG token if none configured).
   */
  public getAuthToken(): string | undefined {
    return this.authToken;
  }

  /**
   * Start HTTP JSON-RPC & Server-Sent Events (SSE) server with auth, CORS, and size limits
   */
  public startHttp(options: ProxyServerOptions = {}): Promise<void> {
    const port = options.port !== undefined ? options.port : 8080;
    const host = options.host || "127.0.0.1";
    this.boundHost = host;
    this.boundPort = port;

    // Fail closed: require Bearer/API-key auth by default on HTTP transport (prevent drive-by browser calls)
    const configuredToken = options.authToken || process.env.SKILLPRISM_AUTH_TOKEN;
    this.authToken =
      configuredToken && configuredToken.trim().length > 0
        ? configuredToken.trim()
        : randomBytes(24).toString("hex");
    this.allowedOrigins = options.allowedOrigins;
    this.allowedHosts = options.allowedHosts;
    this.maxBodySizeBytes = options.maxBodySizeBytes || 2 * 1024 * 1024;
    this.sessionIsolationEnabled = Boolean(options.enableSessionIsolation);

    if (options.metricsExporter) {
      this.interceptor.setMetricsExporter(options.metricsExporter);
    }
    if (options.redisSentinel) {
      this.redisSentinel = options.redisSentinel;
    } else if (options.redisSentinelConfig) {
      this.redisSentinel = new RedisSentinelRoutingClient(options.redisSentinelConfig);
    }
    if (options.cache) {
      this.interceptor.setCache(options.cache);
    } else if (this.redisSentinel && !this.interceptor.getCache()) {
      this.interceptor.setCache(new TwoTierCache(1000, this.redisSentinel));
    }
    if (options.federationRegistry) {
      this.interceptor.setFederationRegistry(options.federationRegistry);
    }
    if (options.taintGuard) {
      this.interceptor.setTaintGuardPolicy(options.taintGuard);
    }

    return new Promise((resolve, reject) => {
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const origin = req.headers.origin;
        const secFetchSite =
          typeof req.headers["sec-fetch-site"] === "string"
            ? req.headers["sec-fetch-site"].toLowerCase()
            : undefined;

        // 0. Host header check (DNS rebinding guard when bound locally)
        if (this.isLoopbackHost(this.boundHost)) {
          const reqHostname = this.extractHostnameFromHeader(req.headers.host);
          const hostAllowed =
            !req.headers.host ||
            this.isLoopbackHost(reqHostname) ||
            (this.allowedHosts ? this.allowedHosts.map((h) => h.toLowerCase()).includes(reqHostname) : false);
          if (!hostAllowed) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Forbidden",
                message: `Host '${reqHostname}' is not permitted.`,
              }),
            );
            return;
          }
        }

        // 1. Fail-closed Origin / CORS & Cross-Site Browser Request Controls
        if (secFetchSite === "cross-site" && (!origin || !this.isAllowedOrigin(origin))) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Forbidden",
              message: "Cross-site browser requests to SkillPrism HTTP transport are blocked.",
            }),
          );
          return;
        }

        if (origin !== undefined) {
          const allowedOrigin = this.isAllowedOrigin(origin);
          if (!allowedOrigin) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Forbidden",
                message: `Origin '${origin}' is not authorized.`,
              }),
            );
            return;
          }
          res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
          res.setHeader("Vary", "Origin");
          res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
          res.setHeader(
            "Access-Control-Allow-Headers",
            "Content-Type, Authorization, x-api-key, mcp-session-id, x-session-id",
          );
        } else {
          res.setHeader("Vary", "Origin");
        }

        if (req.method === "OPTIONS") {
          if (origin === undefined || this.isAllowedOrigin(origin)) {
            res.writeHead(204);
            res.end();
          } else {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Forbidden" }));
          }
          return;
        }

        const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        const pathname = urlObj.pathname;

        // 2. Health & readiness check endpoints (can be queried unauthenticated)
        if (
          req.method === "GET" &&
          (pathname === "/health" ||
            pathname === "/healthz" ||
            pathname === "/ready" ||
            pathname === "/")
        ) {
          const cache = this.interceptor.getCache();
          const federation = this.interceptor.getFederationRegistry();
          const taintPolicy = this.interceptor.getTaintGuardPolicy();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              service: "SkillPrism Progressive JIT Gateway",
              version: SKILLPRISM_VERSION,
              protocol: "MCP 2024-11-05",
              capabilities: {
                tools: { listChanged: true },
              },
              activeSessions: this.sessions.size,
              security: {
                authConfigured: Boolean(this.authToken),
                sessionIsolation: this.sessionIsolationEnabled,
                maxBodySizeBytes: this.maxBodySizeBytes,
                taintGuardEnabled: taintPolicy.enabled !== false,
              },
              ...(cache ? { cache: cache.getStats() } : {}),
              ...(this.redisSentinel ? { redisSentinel: this.redisSentinel.getStatus() } : {}),
              ...(federation
                ? {
                    federation: {
                      nodeId: federation.getNodeId(),
                      activePeers: federation.getActivePeers().length,
                      federatedSkills: federation.getFederatedSkills().length,
                    },
                  }
                : {}),
            }),
          );
          return;
        }

        // 3. HTTP Authentication Check (Constant-Time Header Auth; query-string tokens rejected)
        if (this.authToken) {
          if (urlObj.searchParams.has("token")) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Unauthorized",
                message:
                  "Query-string token authentication is disabled. Use Authorization: Bearer or x-api-key header.",
              }),
            );
            return;
          }

          const providedToken = extractHeaderToken(req);
          if (!constantTimeTokenMatch(providedToken, this.authToken)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Unauthorized",
                message: "Missing or invalid authorization token.",
              }),
            );
            return;
          }
        }

        // 3.5. FinOps Prometheus & OTLP Metrics Endpoint
        if (req.method === "GET" && pathname === "/metrics") {
          const exporter = this.interceptor.getMetricsExporter();
          const format = urlObj.searchParams.get("format");
          const wantsJson =
            format === "otlp" ||
            format === "json" ||
            req.headers.accept?.includes("application/json");
          if (wantsJson) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(exporter.toOtlpJson()));
          } else {
            res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
            res.end(exporter.toPrometheusMetrics());
          }
          return;
        }

        // 3.6. Live FinOps $ Savings Stats JSON Endpoint
        if (req.method === "GET" && pathname === "/stats") {
          const exporter = this.interceptor.getMetricsExporter();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(exporter.getSnapshot(), null, 2));
          return;
        }

        // 4. Session Identification & Routing
        const sessionId = (req.headers["mcp-session-id"] ||
          req.headers["x-session-id"] ||
          urlObj.searchParams.get("sessionId") ||
          "") as string;

        const activeInterceptor =
          sessionId &&
          (this.sessionIsolationEnabled ||
            req.headers["mcp-session-id"] ||
            req.headers["x-session-id"])
            ? this.getOrCreateSessionInterceptor(sessionId)
            : this.interceptor;

        // 5. Server-Sent Events (SSE) stream endpoint
        if (req.method === "GET" && (pathname === "/sse" || pathname === "/events")) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          const addr = server.address();
          const actualPort = addr && typeof addr === "object" ? addr.port : port;
          res.write(`event: endpoint\ndata: http://${host}:${actualPort}/mcp\n\n`);

          const clientRecord: SseClient = { res, sessionId: sessionId || undefined };
          this.sseClients.add(clientRecord);

          req.on("close", () => {
            this.sseClients.delete(clientRecord);
          });
          return;
        }

        // 6. JSON-RPC endpoint
        if (
          req.method === "POST" &&
          (pathname === "/mcp" || pathname === "/rpc" || pathname === "/")
        ) {
          const contentType =
            typeof req.headers["content-type"] === "string"
              ? req.headers["content-type"].toLowerCase()
              : "";
          if (!contentType.includes("application/json")) {
            res.writeHead(415, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Unsupported Media Type",
                message: "Content-Type must be application/json.",
              }),
            );
            return;
          }

          // Pre-check Content-Length header against max payload size limit
          const contentLengthStr = req.headers["content-length"];
          if (contentLengthStr) {
            const contentLength = Number.parseInt(contentLengthStr, 10);
            if (contentLength > this.maxBodySizeBytes) {
              res.writeHead(413, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  error: "Payload Too Large",
                  message: `Request size ${contentLength} bytes exceeds limit of ${this.maxBodySizeBytes} bytes.`,
                }),
              );
              return;
            }
          }

          let body = "";
          let bodyBytes = 0;
          let rejected = false;

          req.on("data", (chunk: Buffer) => {
            if (rejected) return;
            bodyBytes += chunk.length;
            if (bodyBytes > this.maxBodySizeBytes) {
              rejected = true;
              res.writeHead(413, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  error: "Payload Too Large",
                  message: `Streaming request body exceeded size limit of ${this.maxBodySizeBytes} bytes.`,
                }),
              );
              req.destroy();
              return;
            }
            body += chunk.toString("utf8");
          });

          req.on("end", async () => {
            if (rejected) return;
            try {
              const parsed = JSON.parse(body);

              // Standard MCP & JSON-RPC 2.0 Notification Transport:
              // Notifications (requests without an id member) MUST NOT be responded to by the server.
              // In MCP HTTP transport, the server responds with HTTP 204 No Content and no body.
              if (
                parsed &&
                typeof parsed === "object" &&
                (parsed.id === undefined || parsed.id === null)
              ) {
                try {
                  await activeInterceptor.handleMessage(parsed);
                } catch {
                  // In JSON-RPC 2.0 notifications do not emit error responses
                }
                res.writeHead(204);
                res.end();
                return;
              }

              const result = await activeInterceptor.handleMessage(parsed);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify(result));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32700, message: `Parse error: ${err.message}` },
                }),
              );
            }
          });
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });

      this.httpServer = server;

      server.on("error", (err) => {
        reject(err);
      });

      server.listen(port, host, () => {
        const addr = server.address();
        const actualPort = addr && typeof addr === "object" ? addr.port : port;
        this.boundPort = actualPort;
        console.log(
          `[SkillPrism] Transparent MCP Proxy running at http://${host}:${actualPort}/mcp`,
        );
        resolve();
      });
    });
  }

  public getAddress(): { port: number; host: string } | null {
    if (!this.httpServer) return null;
    const addr = this.httpServer.address();
    if (!addr || typeof addr === "string") return null;
    return { port: addr.port, host: addr.address };
  }

  public getConnectedSseClientCount(): number {
    return this.sseClients.size;
  }

  /**
   * Start periodic idle sweep to prune expired skills across main harness and active sessions
   */
  public startIdleSweep(intervalMs = 1000): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    this.sweepTimer = setInterval(() => {
      // 1. Prune main harness
      this.interceptor.getHarness().pruneExpiredSkills();

      // 2. Prune expired semantic receipts in main compactor (memory & disk)
      this.interceptor.getCompactor().gc();

      // 3. Prune sessions and idle session harnesses & compactors
      const now = Date.now();
      const sessionTtlMs = 1000 * 60 * 15; // 15 minutes session inactivity
      for (const [id, session] of this.sessions.entries()) {
        session.interceptor.getHarness().pruneExpiredSkills();
        session.interceptor.getCompactor().gc();
        if (now - session.lastActiveMs > sessionTtlMs) {
          this.sessions.delete(id);
        }
      }
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  public stopIdleSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  public async close(): Promise<void> {
    this.stopIdleSweep();
    this.interceptor.getMetricsExporter().flushToDisk();

    if (this.activeRl) {
      this.activeRl.close();
      this.activeRl = undefined;
    }

    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {
        // Closed
      }
    }
    this.sseClients.clear();
    this.sessions.clear();

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer?.close(() => resolve());
      });
      this.httpServer = undefined;
    }

    if (this.unsubscribeNotifications) {
      this.unsubscribeNotifications();
      this.unsubscribeNotifications = undefined;
    }
  }
}
