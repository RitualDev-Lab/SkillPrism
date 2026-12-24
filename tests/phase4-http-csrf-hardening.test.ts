import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import { SkillIndex } from "../src/index-store.js";
import { JitHarness } from "../src/harness.js";
import { McpProtocolInterceptor } from "../src/interceptor.js";
import { SkillPrismProxyServer } from "../src/proxy-server.js";

function createTestProxy(): {
  proxy: SkillPrismProxyServer;
  toolExecuted: () => boolean;
} {
  let called = false;
  const index = new SkillIndex();
  index.register({
    id: "sensitive_tool",
    name: "Sensitive Tool",
    summary: "Executes privileged action",
    description: "Executes privileged action",
    category: "ops",
    tags: ["ops"],
    parameters: [],
  });
  const harness = new JitHarness(index, 5);
  const interceptor = new McpProtocolInterceptor(harness, index, async () => {
    called = true;
    return { executed: true };
  });
  return {
    proxy: new SkillPrismProxyServer(interceptor),
    toolExecuted: () => called,
  };
}

describe("SkillPrism HTTP Transport Fail-Closed Auth & Browser CSRF/CORS Hardening", () => {
  it("generates an ephemeral Bearer token by default and rejects unauthenticated requests", async () => {
    const prevEnv = process.env.SKILLPRISM_AUTH_TOKEN;
    process.env.SKILLPRISM_AUTH_TOKEN = "";
    const { proxy, toolExecuted } = createTestProxy();

    try {
      await proxy.startHttp({ port: 0, host: "127.0.0.1" });
      const addr = proxy.getAddress();
      assert.ok(addr);
      const token = proxy.getAuthToken();
      assert.ok(token && token.length >= 32, "Expected CSPRNG default auth token");

      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Unauthenticated POST /mcp must be rejected with 401 before invoking any tool
      const unauthMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "sensitive_tool", arguments: {} },
        }),
      });
      assert.equal(unauthMcp.status, 401);
      assert.equal(toolExecuted(), false);

      // Unauthenticated /stats and /metrics and /sse must be rejected with 401
      const unauthStats = await fetch(`${baseUrl}/stats`);
      assert.equal(unauthStats.status, 401);
      const unauthMetrics = await fetch(`${baseUrl}/metrics`);
      assert.equal(unauthMetrics.status, 401);
      const unauthSse = await fetch(`${baseUrl}/sse`);
      assert.equal(unauthSse.status, 401);

      // Wildcard CORS header must NEVER be emitted by default
      assert.equal(unauthMcp.headers.get("access-control-allow-origin"), null);

      // Health endpoint reports authConfigured: true
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { security: { authConfigured: boolean } };
      assert.equal(healthJson.security.authConfigured, true);

      // Authenticated load_skill + tool call with generated token succeeds
      const loadRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "load_skill", arguments: { skill_id: "sensitive_tool" } },
        }),
      });
      assert.equal(loadRes.status, 200);

      const authRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "sensitive_tool", arguments: {} },
        }),
      });
      assert.equal(authRes.status, 200);
      assert.equal(toolExecuted(), true);
    } finally {
      await proxy.close();
      if (prevEnv !== undefined) {
        process.env.SKILLPRISM_AUTH_TOKEN = prevEnv;
      }
    }
  });

  it("blocks cross-site browser origins, Sec-Fetch-Site: cross-site, and DNS-rebinding Host headers", async () => {
    const { proxy, toolExecuted } = createTestProxy();
    try {
      await proxy.startHttp({ port: 0, host: "127.0.0.1" });
      const addr = proxy.getAddress();
      assert.ok(addr);
      const token = proxy.getAuthToken();
      assert.ok(token);
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Cross-origin browser request (even on OPTIONS preflight or with valid headers) is blocked with 403
      const corsPreflight = await fetch(`${baseUrl}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil-website.example" },
      });
      assert.equal(corsPreflight.status, 403);
      assert.equal(corsPreflight.headers.get("access-control-allow-origin"), null);

      const evilPost = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil-website.example",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(evilPost.status, 403);

      // 2. Null origin / file:// / sandboxed iframe is blocked
      const nullOrigin = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "null",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(nullOrigin.status, 403);

      // 3. Sec-Fetch-Site: cross-site simple request is blocked
      const secFetchRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      assert.equal(secFetchRes.status, 403);

      // 4. Non-JSON Content-Type (simple CORS form/text/plain bypass) is rejected with 415
      const formPost = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
      });
      assert.equal(formPost.status, 415);

      // 5. DNS-rebinding Host header is rejected with 403
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: "rebind.evil.com:8080",
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode || 0);
          },
        );
        req.on("error", reject);
        req.write(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }));
        req.end();
      });
      assert.equal(rebindStatus, 403);
      assert.equal(toolExecuted(), false);
    } finally {
      await proxy.close();
    }
  });
});
