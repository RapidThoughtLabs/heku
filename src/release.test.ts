/**
 * End-to-end behaviour of the executor, connectors and discovery tools against
 * a local mock API.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { ToolRegistry } from "./server.js";
import { execute } from "./executor.js";
import { connectorRegistry } from "./connectors/registry.js";
import { HttpConnector } from "./connectors/http.js";
import { CliConnector } from "./connectors/cli.js";
import { GraphqlConnector } from "./connectors/graphql.js";
import { InternalConnector } from "./connectors/internal.js";
import { INTERNAL_CONFIG } from "./internal-config.js";
import { serverSettings, BLOCKED_WHEN_LOCKED } from "./lib/server-settings.js";
import { resolveTool } from "./lib/resolve-tool.js";
import { isToolError } from "./lib/tool-error.js";
import { capResponse } from "./lib/cap-response.js";
import { loadConfig } from "./lib/discovery.js";
import { validateConfig } from "./loader.js";
import { loadConfigEnv, unloadConfigEnv } from "./lib/env-store.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { statusOf, forgetStatus } from "./lib/config-status.js";
import type { McpConfig, ParamDef, ToolDef } from "./types.js";

let base = "";
let closedPort = 0;
const server = http.createServer((req, res) => {
  const send = (status: number, type: string | null, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...(type ? { "content-type": type } : {}), ...headers });
    res.end(body);
  };
  const json = (status: number, value: unknown, type = "application/json") => send(status, type, JSON.stringify(value));
  const path = req.url!.split("?")[0]!;

  if (path === "/empty") return send(201, "application/json", "");
  if (path === "/lists") return json(200, { items: [], note: null });
  if (path === "/nulls") return json(200, { user: null });
  if (path === "/html") return send(502, "text/html", `<!DOCTYPE html><html><title>Bad gateway</title>${"<p>x</p>".repeat(900)}</html>`);
  if (path === "/problem") return json(404, { title: "No such issue" }, "application/problem+json");
  if (path === "/limited") return send(429, "application/json", "{}", { "retry-after": "12" });
  if (path === "/denied") return json(401, { message: "bad credentials" });
  if (path === "/boom") return json(500, { message: "boom ".repeat(500) });
  if (path === "/hang") return; // never answers
  if (path === "/whoami") return json(200, { auth: req.headers.authorization ?? null });
  if (path === "/gql") return json(200, { data: { thing: null }, errors: [{ message: "Entity not found" }] });
  if (path === "/gql-partial") return json(200, { data: { a: 1, b: null }, errors: [{ message: "b failed" }] });
  return json(200, { path: req.url });
});

const registry = new ToolRegistry();
const internal = new InternalConnector();

const param = (name: string, extra: Partial<ParamDef> = {}): ParamDef =>
  ({ name, type: "string", required: false, description: name, location: "query", ...extra });

const get = (name: string, path: string, params: ParamDef[] = [], extra: Partial<ToolDef> = {}): ToolDef =>
  ({ name, description: `Tool ${name}`, method: "GET", path, params, ...extra });

beforeAll(async () => {
  // A port that was free a moment ago, so connecting to it is refused.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as { port: number }).port;
  await new Promise((r) => probe.close(r));

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  for (const c of [new HttpConnector(), new CliConnector(), new GraphqlConnector(), internal]) {
    connectorRegistry.register(c);
  }
  internal.bind({ registry, notifyToolsChanged: async () => {}, configDir: "/nonexistent" });

  registry.registerConfig(INTERNAL_CONFIG);
  registry.registerConfig({
    id: "mock-http",
    name: "Mock",
    connector: { type: "http", base_url: base },
    tools: [
      get("repo", "/repos/{{owner}}/{repo}", [
        param("owner", { location: "path", required: true }),
        param("repo", { location: "path", required: true }),
      ]),
      get("empty", "/empty", [], { method: "POST" }),
      get("lists", "/lists"),
      get("nulls", "/nulls"),
      get("html", "/html"),
      get("problem", "/problem"),
      get("limited", "/limited"),
      get("denied", "/denied"),
      get("boom", "/boom", [], { method: "POST" }),
      get("create_issue", "/issues", [param("title", { required: true })]),
    ],
  });
  registry.registerConfig({
    id: "dead-http",
    name: "Dead",
    connector: { type: "http", base_url: `http://127.0.0.1:${closedPort}` },
    tools: [get("ping", "/")],
  });
  registry.registerConfig({
    id: "mock-cli",
    name: "Cli",
    connector: { type: "cli", timeout_ms: 200 },
    tools: [
      { name: "broken", description: "exits 3", command: "echo nope >&2; exit 3", params: [] },
      { name: "slow", description: "times out", command: "exec sleep 5", params: [] },
    ],
  });
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const found = resolveTool(registry, name);
  if ("failure" in found) return { success: false, data: found.failure as unknown };
  return execute(found.tool, args);
}

describe("config write lock", () => {
  it("blocks every mutating tool directly, through invoke, and nested", async () => {
    serverSettings.configWriteLock = true;
    try {
      for (const name of BLOCKED_WHEN_LOCKED) {
        const tool = registry.get(name)!;
        const args = Object.fromEntries(tool.tool.params.filter((p) => p.required).map((p) =>
          [p.name, p.type === "object" ? {} : "x"]));
        for (const result of [
          await call(name, args),
          await call("heku.invoke", { tool: name, args }),
          await call("heku.invoke", { tool: name.replace("heku.", ""), args }),
        ]) {
          expect(result.data, name).toMatchObject({ error: "write_locked", retry: "no" });
        }
        const nested = await call("heku.invoke", { tool: "heku.invoke", args: { tool: name, args } });
        expect(nested.success, name).toBe(false);
        expect(nested.data).toMatchObject({ error: "invalid_args" });
      }
    } finally {
      serverSettings.configWriteLock = false;
    }
  });
});

describe("results that used to look wrong", () => {
  it("accepts {{param}} and {param} in paths", async () => {
    const r = await call("mock-http.repo", { owner: "alice", repo: "x" });
    expect(r.data).toEqual({ path: "/repos/alice/x" });
  });

  it("treats an empty body as success", async () => {
    expect((await call("mock-http.empty")).data).toEqual({ ok: true, status: 201 });
  });

  it("keeps empty lists and never returns a bare object", async () => {
    expect((await call("mock-http.lists")).data).toEqual({ items: [] });
    expect((await call("mock-http.nulls")).data).toEqual({ user: null });
    expect((await call("heku.search", { query: "zzzz" })).data).toMatchObject({ matches: [] });
  });

  it("fails a GraphQL call where nothing came back, and warns on a partial one", async () => {
    const tool = (endpoint: string) => ({
      configId: "g",
      connectorConfig: { type: "graphql" as const, endpoint },
      tool: { name: "q", description: "q", params: [], query: "query { thing }" },
    });
    const none = await execute(tool(`${base}/gql`), {});
    expect(none.success).toBe(false);
    expect(none.data).toMatchObject({ error: "graphql_error", message: "Entity not found" });

    const partial = await execute(tool(`${base}/gql-partial`), {});
    expect(partial.success).toBe(true);
    expect(partial.data).toMatchObject({ a: 1, warnings: ["b failed"] });
  });
});

describe("URLs", () => {
  // Same server under two names, so the two count as different hosts.
  const other = () => base.replace("127.0.0.1", "localhost");
  let envDir = "";

  beforeAll(async () => {
    envDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "heku-url-test-"));
    const envFile = nodePath.join(envDir, "mcp.urls.env");
    fs.writeFileSync(envFile, "URL_TEST_TOKEN=secret-token\n");
    await loadConfigEnv("urls", envFile);

    // Through the loader, as a config file on disk would be.
    registry.registerConfig(validateConfig({
      id: "urls",
      name: "Urls",
      connector: { type: "http", base_url: `http://127.0.0.1:${closedPort}/v1`, auth: { type: "bearer", token_env: "URL_TEST_TOKEN" } },
      tools: [
        get("full", `${base}/search?fixed=1`, [param("name")]),
        get("own_base", "/items/{id}", [param("id", { location: "path", required: true })], { base_url: `${base}/api/` }),
        get("full_other", `${other()}/whoami`),
        get("own_base_other", "/whoami", [], { base_url: other() }),
      ],
    }, "mcp.urls.json"));
    registry.registerConfig({
      id: "same-host",
      name: "Same host",
      connector: { type: "http", base_url: `${base}/`, auth: { type: "bearer", token_env: "URL_TEST_TOKEN" } },
      tools: [get("no_slash", "whoami"), get("full_same", `${base}/whoami`)],
    });
    await loadConfigEnv("same-host", nodePath.join(envDir, "mcp.urls.env"));
  });

  afterAll(() => {
    unloadConfigEnv("urls");
    unloadConfigEnv("same-host");
    fs.rmSync(envDir, { recursive: true, force: true });
  });

  it("uses a full-URL path as it is, instead of adding it to base_url", async () => {
    const r = await call("urls.full", { name: "Pune" });
    expect(r).toMatchObject({ success: true, data: { path: "/search?fixed=1&name=Pune" } });
  });

  it("keeps a tool's own base_url from the config file", async () => {
    const r = await call("urls.own_base", { id: "7" });
    expect(r).toMatchObject({ success: true, data: { path: "/api/items/7" } });
  });

  it("joins a path without a leading slash", async () => {
    expect((await call("same-host.no_slash")).data).toEqual({ auth: "Bearer secret-token" });
  });

  it("sends credentials only to the config's own host", async () => {
    expect((await call("same-host.full_same")).data).toEqual({ auth: "Bearer secret-token" });
    expect((await call("urls.full_other")).data).toEqual({ auth: null });
    expect((await call("urls.own_base_other")).data).toEqual({ auth: null });
  });

  it("rejects a tool base_url that is not a full URL", () => {
    const bad = { id: "bad", name: "Bad", connector: { type: "http", base_url: base }, tools: [get("t", "/x", [], { base_url: "api.example.com" })] };
    expect(() => validateConfig(bad, "mcp.bad.json")).toThrow(/base_url must be a full http\(s\) URL/);
  });
});

describe("failures", () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["dead-http.ping", {}, { error: "connection_refused", retry: "wait" }],
    ["mock-http.create_isue", {}, { error: "unknown_tool", next: "Did you mean mock-http.create_issue?" }],
    ["mock-http.create_issue", {}, { error: "invalid_args", retry: "fix_args" }],
    ["mock-http.create_issue", { title: "a", colour: "red" }, { error: "invalid_args", retry: "fix_args" }],
    ["heku.invoke", { tool: "mock-http.create_issue", title: "a" }, { error: "invalid_args" }],
    ["heku.list_tools", { config_id: "mock-htp" }, { error: "unknown_config", next: "Did you mean mock-http?" }],
    ["mock-cli.broken", {}, { error: "command_failed", detail: { exit_code: 3, timed_out: false, stderr: "nope" } }],
    ["mock-cli.slow", {}, { error: "timeout", retry: "check_first" }],
    ["mock-http.denied", {}, { error: "auth_missing", retry: "no" }],
    ["mock-http.limited", {}, { error: "rate_limited", retry: "wait", next: "Wait 12s, then call again." }],
    ["mock-http.html", {}, { error: "server_error", detail: "Bad gateway" }],
    ["mock-http.problem", {}, { error: "not_found", detail: { title: "No such issue" } }],
    ["mock-http.boom", {}, { error: "server_error", retry: "check_first" }],
  ];

  it.each(cases)("%s %j", async (name, args, expected) => {
    const result = await call(name, args);
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject(expected);
    expect(isToolError(result.data)).toBe(true);
    expect(JSON.stringify(result.data).length).toBeLessThan(1600); // ≈ 400 tokens
  });

  it("accepts args sent as a JSON string and a bare tool name", async () => {
    const r = await call("invoke", { tool: "create_issue", args: '{"title":"a"}' });
    expect(r.success).toBe(true);
  });
});

describe("response cap", () => {
  it("drops whole items and reports the total", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ i, text: "y".repeat(200) }));
    const capped = capResponse({ rows }, 4000) as { rows: Array<Record<string, unknown>> };
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(4000);
    expect(capped.rows.at(-1)).toMatchObject({ _heku: "array-truncated", total: 500 });
  });

  it("still fits when there is no array to trim", () => {
    const wide = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, "v".repeat(20)]));
    expect(JSON.stringify(capResponse(wide, 4000)).length).toBeLessThan(4000);
  });
});

describe("discovery stays small on a huge schema", () => {
  // Recursive filter inputs, like Linear's: 500 tools, deeply nested params.
  const filter = (depth: number): ParamDef => ({
    name: "filter", type: "object", required: false, description: "Filter. ".repeat(20),
    properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
      `field${i}`,
      depth > 0 && i < 3 ? filter(depth - 1) : param(`field${i}`),
    ])),
  });

  beforeAll(() => {
    registry.registerConfig({
      id: "big-graphql",
      name: "Big",
      connector: { type: "graphql", endpoint: "http://unused" },
      tools: Array.from({ length: 500 }, (_, i) => ({
        name: i === 400 ? "issueCreate" : `issueThing${i}`,
        description: i === 400 ? "Creates a new issue" : "Operates on an issue. ".repeat(10),
        query: "query { secretQueryText }",
        params: [filter(3), param("teamId", { required: true })],
      })),
    });
  });

  const within = async (name: string, args: Record<string, unknown>, chars: number) => {
    const result = await call(name, args);
    const text = JSON.stringify(result.data);
    expect(result.success).toBe(true);
    expect(text.length).toBeLessThanOrEqual(chars);
    expect(text).not.toContain("secretQueryText");
    return result.data as Record<string, never>;
  };

  it("search: ranked and compact", async () => {
    const data = await within("heku.search", { query: "create issue", config: "big-graphql" }, 3200);
    expect((data["matches"] as unknown as Array<{ tool: string }>)[0]!.tool).toBe("big-graphql.issueCreate");
    await within("heku.search", { query: "issue", limit: 20 }, 8500);
    await within("heku.search", { config: "big-graphql" }, 3200);
  });

  it("exact name and get_tool: one tool, bounded", async () => {
    await within("heku.search", { query: "big-graphql.issueCreate" }, 4000);
    await within("heku.get_tool", { qualified_name: "big-graphql.issueCreate" }, 4000);
  });

  it("list_tools: pages that reach every tool", async () => {
    let offset: number | undefined = 0;
    let seen = 0;
    while (offset !== undefined) {
      const data: Record<string, unknown> = await within(
        "heku.list_tools", { config_id: "big-graphql", offset, limit: 100 }, 8000);
      seen += (data["tools"] as unknown[]).length;
      offset = data["next_offset"] as number | undefined;
    }
    expect(seen).toBe(500);
  });
});

describe("background loading", () => {
  const slow = (): McpConfig => ({
    id: "slow-graphql",
    name: "Slow",
    connector: { type: "graphql", endpoint: `${base}/hang`, timeout_ms: 150 },
    tools: [],
  });

  it("reports loading, then the reason it failed", async () => {
    const loading = loadConfig(slow(), registry);
    expect(resolveTool(registry, "slow-graphql.x")).toMatchObject({ failure: { retry: "wait" } });
    expect(await loading).toBe(false);
    expect(statusOf("slow-graphql")).toMatchObject({ state: "failed" });
    const list = await call("heku.list_configs");
    expect(JSON.stringify(list.data)).toContain("timed out");
  });

  it("does not bring back a config deleted while loading", async () => {
    const loading = loadConfig(slow(), registry);
    forgetStatus("slow-graphql");
    expect(await loading).toBe(false);
    expect(statusOf("slow-graphql")).toBeUndefined();
  });
});
