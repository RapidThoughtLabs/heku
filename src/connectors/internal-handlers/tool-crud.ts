/**
 * Tool CRUD handlers for the internal connector.
 *
 * These handlers read/write mcp.{id}.json files, modifying the tools[] array.
 * The hot-reload watcher detects changes and re-registers tools automatically.
 */

import fs from "node:fs";
import path from "node:path";
import { validateConfig } from "../../loader.js";
import type { ConnectorResult } from "../base.js";
import type { InternalContext } from "../internal.js";
import { fail } from "../../lib/tool-error.js";
import { resolveTool, unknownConfig } from "../../lib/resolve-tool.js";
import { statusOf } from "../../lib/config-status.js";
import { describeTool, summarizeTool, toInteger } from "./search-ops.js";

// ── helpers ──────────────────────────────────────────────────────────

function configFilePath(configDir: string, id: string): string {
  return path.join(configDir, `mcp.${id}.json`);
}

function readRawConfig(configDir: string, id: string): Record<string, unknown> | null {
  const filePath = configFilePath(configDir, id);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function writeConfig(configDir: string, id: string, raw: Record<string, unknown>): void {
  const filePath = configFilePath(configDir, id);
  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2) + "\n", "utf-8");
}

// ── handlers ─────────────────────────────────────────────────────────

export async function handleAddTool(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const configId = args.config_id as string | undefined;
  const toolDef  = args.tool;

  if (!configId) return { success: false, data: { error: "config_id is required" } };
  if (!toolDef || typeof toolDef !== "object") {
    return { success: false, data: { error: "tool must be an object" } };
  }

  const raw = readRawConfig(ctx.configDir, configId);
  if (!raw) return { success: false, data: { error: `Config "${configId}" not found` } };

  const tools = Array.isArray(raw.tools) ? [...(raw.tools as unknown[])] : [];
  const tool = toolDef as Record<string, unknown>;

  // Check for duplicate name
  if (tools.some((t) => (t as Record<string, unknown>).name === tool.name)) {
    return {
      success: false,
      data: { error: `Tool "${tool.name}" already exists in config "${configId}". Use update_tool to modify it.` },
    };
  }

  tools.push(toolDef);
  const updated = { ...raw, tools };

  // Validate the whole config with the new tool
  try {
    validateConfig(updated, `mcp.${configId}.json`);
  } catch (err) {
    return { success: false, data: { error: `Validation failed: ${(err as Error).message}` } };
  }

  writeConfig(ctx.configDir, configId, updated);

  return {
    success: true,
    data: {
      config_id: configId,
      tool_name: tool.name,
      message: `Tool "${tool.name}" added to "${configId}". Hot-reload will register it.`,
    },
  };
}

export async function handleRemoveTool(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const configId  = args.config_id as string | undefined;
  const toolName  = args.tool_name as string | undefined;

  if (!configId)  return { success: false, data: { error: "config_id is required" } };
  if (!toolName)  return { success: false, data: { error: "tool_name is required" } };

  const raw = readRawConfig(ctx.configDir, configId);
  if (!raw) return { success: false, data: { error: `Config "${configId}" not found` } };

  const tools = Array.isArray(raw.tools) ? (raw.tools as unknown[]) : [];
  const before = tools.length;
  const after  = tools.filter((t) => (t as Record<string, unknown>).name !== toolName);

  if (after.length === before) {
    return { success: false, data: { error: `Tool "${toolName}" not found in config "${configId}"` } };
  }

  const updated = { ...raw, tools: after };

  // Validate — will fail if tools becomes empty for non-discoverable connector
  try {
    validateConfig(updated, `mcp.${configId}.json`);
  } catch (err) {
    return { success: false, data: { error: `Cannot remove: ${(err as Error).message}` } };
  }

  writeConfig(ctx.configDir, configId, updated);

  return {
    success: true,
    data: { config_id: configId, tool_name: toolName, message: `Tool "${toolName}" removed from "${configId}".` },
  };
}

export async function handleUpdateTool(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const configId  = args.config_id as string | undefined;
  const toolName  = args.tool_name as string | undefined;
  const updates   = args.updates;

  if (!configId) return { success: false, data: { error: "config_id is required" } };
  if (!toolName) return { success: false, data: { error: "tool_name is required" } };
  if (!updates || typeof updates !== "object") {
    return { success: false, data: { error: "updates must be an object" } };
  }

  const raw = readRawConfig(ctx.configDir, configId);
  if (!raw) return { success: false, data: { error: `Config "${configId}" not found` } };

  const connectorType = (raw.connector as Record<string, unknown> | undefined)?.type as string | undefined;
  const DISCOVERABLE = ["mcp", "graphql", "grpc"];

  if (connectorType && DISCOVERABLE.includes(connectorType)) {
    // Discoverable connectors: write to overlays{} so user edits survive reconnects
    const overlays = ((raw.overlays ?? {}) as Record<string, unknown>);
    const existing = (overlays[toolName] as Record<string, unknown> | undefined) ?? {};
    const merged = { ...existing, ...(updates as object) };
    writeConfig(ctx.configDir, configId, { ...raw, overlays: { ...overlays, [toolName]: merged } });
    return {
      success: true,
      data: { config_id: configId, tool_name: toolName, message: `Tool "${toolName}" overlay updated.` },
    };
  }

  // Non-discoverable connectors: update tools[] directly
  const tools = Array.isArray(raw.tools) ? [...(raw.tools as unknown[])] : [];
  const idx   = tools.findIndex((t) => (t as Record<string, unknown>).name === toolName);

  if (idx === -1) {
    return { success: false, data: { error: `Tool "${toolName}" not found in config "${configId}"` } };
  }

  const merged = { ...(tools[idx] as object), ...(updates as object) };
  tools[idx]   = merged;
  const updated = { ...raw, tools };

  try {
    validateConfig(updated, `mcp.${configId}.json`);
  } catch (err) {
    return { success: false, data: { error: `Validation failed: ${(err as Error).message}` } };
  }

  writeConfig(ctx.configDir, configId, updated);

  return {
    success: true,
    data: { config_id: configId, tool_name: toolName, message: `Tool "${toolName}" updated.` },
  };
}

/** Characters of JSON per page, roughly 2,000 tokens. */
const PAGE_CHARS = 7000;

export async function handleListTools(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const scopeId = (args.config_id as string | undefined) ?? "heku";
  const all = ctx.registry.list().filter((rt) => rt.configId === scopeId);

  if (all.length === 0) {
    const status = statusOf(scopeId);
    if (status?.state === "loading") {
      return fail("config_loading", `"${scopeId}" is still loading its tools.`, "wait");
    }
    if (status?.state === "failed") {
      return fail("config_failed", `"${scopeId}" did not load: ${status.reason}`, "no");
    }
    return { success: false, data: unknownConfig(ctx.registry, scopeId) };
  }

  const offset = toInteger(args.offset, 0, 0, all.length);
  const limit = toInteger(args.limit, 50, 1, 100);
  const tools = [];
  let used = 0;
  for (const rt of all.slice(offset, offset + limit)) {
    const entry = summarizeTool(rt, { about: 80, args: 160, depth: 0 });
    used += JSON.stringify(entry).length;
    if (used > PAGE_CHARS && tools.length > 0) break;
    tools.push(entry);
  }

  const next = offset + tools.length;
  return {
    success: true,
    data: { tools, total: all.length, ...(next < all.length ? { next_offset: next } : {}) },
  };
}

export async function handleGetTool(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const name = args.qualified_name as string | undefined;
  if (!name) {
    return fail("invalid_args", "qualified_name is required (config_id.tool_name).", "fix_args");
  }

  const found = resolveTool(ctx.registry, name);
  if ("failure" in found) return { success: false, data: found.failure };

  return { success: true, data: describeTool(found.tool) };
}
