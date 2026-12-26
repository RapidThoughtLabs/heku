/**
 * Load state per config, so a config that is still discovering (or failed to)
 * is visible instead of silently missing.
 *
 * Every load takes a token; a later load, edit or delete invalidates it, so a
 * slow discovery can never bring back a config that has since changed.
 */

import { getRuntime } from "../lifecycle/pipeline.js";

export type ConfigState = "loading" | "ready" | "failed";

export interface ConfigStatus {
  id: string;
  name?: string;
  description?: string;
  state: ConfigState;
  reason?: string;
}

const statuses = new Map<string, ConfigStatus>();
const generations = new Map<string, number>();

export function invalidateLoad(configId: string): void {
  generations.set(configId, (generations.get(configId) ?? 0) + 1);
}

export function beginLoad(config: { id: string; name?: string; description?: string }): number {
  invalidateLoad(config.id);
  statuses.set(config.id, {
    id: config.id,
    name: config.name,
    description: config.description,
    state: "loading",
  });
  return generations.get(config.id)!;
}

export function isCurrent(configId: string, token: number): boolean {
  return generations.get(configId) === token;
}

export function setStatus(configId: string, state: ConfigState, reason?: string): void {
  const existing = statuses.get(configId) ?? { id: configId, state };
  statuses.set(configId, { ...existing, state, reason });
}

export function forgetStatus(configId: string): void {
  invalidateLoad(configId);
  statuses.delete(configId);
}

/** MCP servers report through the lifecycle pipeline, which wins when present. */
export function statusOf(configId: string): ConfigStatus | undefined {
  const own = statuses.get(configId);
  const runtime = getRuntime(configId);
  if (!runtime) return own;

  const base = own ?? { id: configId, state: "loading" as ConfigState };
  if (runtime.state === "running") return { ...base, state: "ready", reason: undefined };
  if (runtime.state === "installing" || runtime.state === "starting" ||
      (runtime.state === "installed" && !runtime.parkReason)) {
    return { ...base, state: "loading", reason: undefined };
  }
  return { ...base, state: "failed", reason: runtime.lastError ?? runtime.parkReason ?? runtime.state };
}

export function allStatuses(): ConfigStatus[] {
  return [...statuses.keys()].map((id) => statusOf(id)!);
}
