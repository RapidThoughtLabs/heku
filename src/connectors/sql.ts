import type { IConnector, ConnectorResult } from "./base.js";
import type { SqlConnectorConfig, RegisteredTool } from "../types.js";
import { getAdapter } from "./sql/adapters/index.js";
import type { SqlPool } from "./sql/adapters/types.js";

interface SqlChild {
  configId: string;
  config: SqlConnectorConfig;
  pool: SqlPool;
}

export class SqlConnector implements IConnector {
  readonly type = "sql" as const;
  private children = new Map<string, SqlChild>();
  private opening = new Map<string, Promise<SqlChild>>();

  async reinitConfig(configId: string, config: SqlConnectorConfig): Promise<void> {
    const existing = this.children.get(configId);
    if (existing) {
      await existing.pool.close().catch(() => {/* best-effort */});
      this.children.delete(configId);
    }
    this.opening.delete(configId);
    try {
      await this.#open(configId, config);
    } catch (err) {
      // Not fatal: the next call tries again and reports the reason.
      console.error(`[sql-connector] init "${configId}" (${config.dialect}):`, (err as Error).message);
    }
  }

  async teardown(): Promise<void> {
    for (const child of this.children.values()) {
      await child.pool.close().catch(() => {/* best-effort */});
    }
    this.children.clear();
  }

  async execute(tool: RegisteredTool, args: Record<string, unknown>): Promise<ConnectorResult> {
    const sql = tool.tool.sql;
    if (!sql) {
      return { success: false, data: { error: `Tool "${tool.tool.name}" has no "sql" field` } };
    }

    const child = await this.#open(tool.configId, tool.connectorConfig as SqlConnectorConfig);
    const params = collectParams(tool, args);
    const opts = {
      timeout_ms: Math.min(tool.tool.timeout_ms ?? child.config.default_timeout_ms ?? 30_000, 120_000),
      max_rows: Math.min(tool.tool.max_rows ?? child.config.default_max_rows ?? 1_000, 10_000),
    };

    const result = await child.pool.query(sql, params, opts);
    return { success: true, data: result };
  }

  #open(configId: string, config: SqlConnectorConfig): Promise<SqlChild> {
    const existing = this.children.get(configId);
    if (existing) return Promise.resolve(existing);
    let pending = this.opening.get(configId);
    if (!pending) {
      pending = (async () => {
        const adapter = await getAdapter(config.dialect);
        const pool = await adapter.createPool(configId, config);
        const child = { configId, config, pool };
        this.children.set(configId, child);
        return child;
      })().finally(() => this.opening.delete(configId));
      this.opening.set(configId, pending);
    }
    return pending;
  }
}

function collectParams(tool: RegisteredTool, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of tool.tool.params) {
    const v = args[p.name] ?? p.default;
    if (v !== undefined) out[p.name] = v;
  }
  return out;
}
