/**
 * Bring a config's tools into the registry. Discovery (GraphQL, gRPC, MCP) can
 * be slow, so callers don't wait on it: each config registers when it is ready.
 */

import type {
  McpConfig, McpConnectorConfig, GraphqlConnectorConfig, GrpcConnectorConfig,
  SqlConnectorConfig, MongoConnectorConfig,
} from "../types.js";
import type { ToolRegistry } from "../server.js";
import { connectorRegistry } from "../connectors/registry.js";
import type { GraphqlConnector } from "../connectors/graphql.js";
import type { GrpcConnector } from "../connectors/grpc.js";
import type { McpConnector } from "../connectors/mcp.js";
import type { SqlConnector } from "../connectors/sql.js";
import type { MongoConnector } from "../connectors/mongodb.js";
import { beginLoad, isCurrent, setStatus } from "./config-status.js";
import { enqueueTask, setRuntimeState } from "../lifecycle/pipeline.js";

export function needsDiscovery(config: McpConfig): boolean {
  const { type } = config.connector;
  return type === "mcp" || ((type === "graphql" || type === "grpc") && config.tools.length === 0);
}

async function discover(config: McpConfig): Promise<void> {
  const { type } = config.connector;
  if (type === "graphql") {
    const gql = connectorRegistry.get("graphql") as GraphqlConnector;
    await gql.reinitConfig(config.id, config.connector as GraphqlConnectorConfig, config.overlays);
    config.tools = gql.getDiscoveredTools(config.id);
  } else {
    const grpc = connectorRegistry.get("grpc") as GrpcConnector;
    await grpc.reinitConfig(config.id, config.connector as GrpcConnectorConfig, config.overlays);
    config.tools = grpc.getDiscoveredTools(config.id);
  }
}

/** Database connections open in the background; a failure is reported on first call. */
function connectDatabase(config: McpConfig): void {
  if (config.connector.type === "sql") {
    const sql = connectorRegistry.get("sql") as SqlConnector;
    void sql.reinitConfig(config.id, config.connector as SqlConnectorConfig);
  }
  if (config.connector.type === "mongodb") {
    const mongo = connectorRegistry.get("mongodb") as MongoConnector;
    void mongo.reinitConfig(config.id, config.connector as MongoConnectorConfig);
  }
}

/**
 * Register any non-MCP config. Returns false if it failed, or if the config was
 * edited or deleted while it was loading.
 */
export async function loadConfig(config: McpConfig, registry: ToolRegistry): Promise<boolean> {
  if (!needsDiscovery(config)) {
    registry.registerConfig(config);
    connectDatabase(config);
    setStatus(config.id, "ready");
    return true;
  }

  const token = beginLoad(config);
  try {
    await discover(config);
  } catch (err) {
    if (isCurrent(config.id, token)) setStatus(config.id, "failed", (err as Error).message);
    console.error(`[discovery] "${config.id}" failed:`, (err as Error).message);
    return false;
  }
  if (!isCurrent(config.id, token)) return false;

  if (config.tools.length === 0) {
    setStatus(config.id, "failed", "No tools were discovered");
    return false;
  }
  registry.registerConfig(config);
  setStatus(config.id, "ready");
  return true;
}

/**
 * Start an MCP server at boot. Runs on the pipeline's per-config queue, so a
 * hot reload of the same file waits for it rather than connecting twice.
 */
export function startMcpConfig(
  config: McpConfig,
  filePath: string,
  mcp: McpConnector,
  registry: ToolRegistry,
  notifyToolsChanged: () => Promise<void>,
): void {
  const token = beginLoad(config);
  enqueueTask(config.id, async () => {
    if (!isCurrent(config.id, token)) return;
    try {
      await mcp.startConfig(config.id, config.connector as McpConnectorConfig, filePath);
    } catch (err) {
      const reason = (err as Error).message;
      setRuntimeState(config.id, { state: "error", lastError: reason });
      console.error(`[mcp-connector] Failed to connect to "${config.id}":`, reason);
      return;
    }
    if (!isCurrent(config.id, token)) return;
    config.tools = mcp.getDiscoveredTools(config.id);
    registry.registerConfig(config);
    await notifyToolsChanged();
  });
}
