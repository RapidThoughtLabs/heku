/**
 * In-memory server settings. They reset on restart, which is intentional.
 * Lives in lib/ so the executor can read them without importing the admin API.
 */

export type ServerLogLevel = "debug" | "info" | "warn" | "error";
export type ManifestStyle = "flat" | "namespaced";

export const serverSettings: {
  hotReload: boolean;
  logLevel: ServerLogLevel;
  manifestStyle: ManifestStyle;
  configWriteLock: boolean;
  blockAutoInstall: boolean;
  blockAutoStart: boolean;
} = {
  hotReload: true,
  logLevel: "info",
  manifestStyle: "flat",
  configWriteLock: false,
  blockAutoInstall: false,
  blockAutoStart: false,
};

export function getServerSettings() {
  return { ...serverSettings };
}

/** Tools an LLM may not call while the Config Write Lock is on. */
export const BLOCKED_WHEN_LOCKED: ReadonlySet<string> = new Set([
  "heku.create_config", "heku.update_config", "heku.delete_config",
  "heku.add_tool",      "heku.remove_tool",   "heku.update_tool",
  "heku.registry_install", "heku.registry_update", "heku.auth_set",
]);
