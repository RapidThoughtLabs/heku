/**
 * How much context heku's responses cost a model, with limits that fail CI.
 *
 *   npx tsx scripts/bench-context.ts [introspection.json]
 *
 * Without a file it generates a schema of 500 mutations with recursive filters.
 * Token counts use the o200k tokenizer when client/node_modules has it, and
 * characters / 4 otherwise.
 */

import fs from "node:fs";
import http from "node:http";
import { ToolRegistry } from "../src/server.js";
import { execute } from "../src/executor.js";
import { connectorRegistry } from "../src/connectors/registry.js";
import { HttpConnector } from "../src/connectors/http.js";
import { GraphqlConnector } from "../src/connectors/graphql.js";
import { InternalConnector } from "../src/connectors/internal.js";
import { INTERNAL_CONFIG } from "../src/internal-config.js";
import { loadConfig } from "../src/lib/discovery.js";

async function tokenizer(): Promise<(text: string) => number> {
  try {
    const path = "../client/node_modules/gpt-tokenizer/esm/encoding/o200k_base.js";
    const { encode } = (await import(path)) as { encode(t: string): number[] };
    return (t) => encode(t).length;
  } catch {
    return (t) => Math.ceil(t.length / 4);
  }
}

function generatedSchema(): unknown {
  const named = (kind: string, name: string) => ({ kind, name, ofType: null });
  const field = (name: string, type: unknown) => ({ name, description: `The ${name}. `.repeat(6), type, defaultValue: null });
  const input = (name: string, inputFields: unknown[]) =>
    ({ kind: "INPUT_OBJECT", name, description: null, fields: null, inputFields, enumValues: null });

  const filters = Array.from({ length: 8 }, (_, i) =>
    input(`Filter${i}`, [
      ...Array.from({ length: 10 }, (_, j) => field(`field${j}`, named("SCALAR", "String"))),
      ...[1, 2, 3].map((k) => field(`nested${k}`, named("INPUT_OBJECT", `Filter${(i + k) % 8}`))),
    ]),
  );
  const mutations = Array.from({ length: 500 }, (_, i) => ({
    name: i === 400 ? "issueCreate" : `thing${i}Update`,
    description: i === 400 ? "Creates a new issue." : "Updates one thing in the workspace. ".repeat(4),
    args: [field("filter", named("INPUT_OBJECT", `Filter${i % 8}`))],
    type: named("SCALAR", "String"),
  }));
  return {
    data: {
      __schema: {
        queryType: null,
        mutationType: { name: "Mutation" },
        types: [{ kind: "OBJECT", name: "Mutation", description: null, fields: mutations, inputFields: null, enumValues: null }, ...filters],
      },
    },
  };
}

const schema = process.argv[2] ? fs.readFileSync(process.argv[2], "utf-8") : JSON.stringify(generatedSchema());
const issues = Array.from({ length: 30 }, (_, i) => ({
  id: 1000 + i, number: i, title: `Issue number ${i}`, state: "open", body: "Something is broken. ".repeat(4),
  user: { login: "alice", id: 1 }, labels: [], milestone: null,
}));

const server = http.createServer((req, res) => {
  if (req.url === "/graphql") return void res.writeHead(200, { "content-type": "application/json" }).end(schema);
  if (req.url === "/issues") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(issues));
  res.writeHead(502, { "content-type": "text/html" })
    .end(`<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>${"<div>upstream</div>".repeat(400)}</body></html>`);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const registry = new ToolRegistry();
const internal = new InternalConnector();
for (const c of [new HttpConnector(), new GraphqlConnector(), internal]) connectorRegistry.register(c);
internal.bind({ registry, notifyToolsChanged: async () => {}, configDir: "/nonexistent" });

registry.registerConfig(INTERNAL_CONFIG);
registry.registerConfig({
  id: "mock-http", name: "Mock", connector: { type: "http", base_url: base },
  tools: ["issues", "gateway"].map((name) => ({ name, description: name, method: "GET" as const, path: `/${name}`, params: [] })),
});
await loadConfig(
  { id: "big-graphql", name: "Big", connector: { type: "graphql", endpoint: `${base}/graphql` }, tools: [] },
  registry,
);

const count = await tokenizer();
const run = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await execute(registry.get(name)!, args);
  return { data: result.data as Record<string, unknown>, tokens: count(JSON.stringify(result.data)) };
};

const search = await run("heku.search", { query: "create issue", config: "big-graphql" });
const searchAll = await run("heku.search", { query: "create issue" });
const page = await run("heku.list_tools", { config_id: "big-graphql" });
const thirty = await run("mock-http.issues");
const gateway = await run("mock-http.gateway");
const rank = 1 + (search.data["matches"] as Array<{ tool: string }>).findIndex((m) => m.tool === "big-graphql.issueCreate");

const rows: Array<[string, number, number]> = [
  ['search "create issue", one config', search.tokens, 800],
  ['search "create issue", all configs', searchAll.tokens, 800],
  ["list_tools, one page", page.tokens, 2000],
  ["30-issue HTTP response", thirty.tokens, 2400],
  ["HTML 502 page", gateway.tokens, 100],
];
console.log(`\n${registry.size()} tools registered\n`);
for (const [label, value, limit] of rows) {
  console.log(`${value <= limit ? "ok  " : "OVER"} ${label.padEnd(38)} ${String(value).padStart(6)} tokens (limit ${limit})`);
}
console.log(`${rank >= 1 && rank <= 3 ? "ok  " : "OVER"} ${"rank of issueCreate".padEnd(38)} ${String(rank || "none").padStart(6)}`);

server.close();
process.exit(rows.every(([, v, l]) => v <= l) && rank >= 1 && rank <= 3 ? 0 : 1);
