/** Find the tool a caller meant, or explain why there isn't one. */

import type { RegisteredTool } from "../types.js";
import { closestConnector as closest } from "./closest-match.js";
import { allStatuses, statusOf } from "./config-status.js";
import { toolError, type ToolErrorData } from "./tool-error.js";

interface Registry {
  get(name: string): RegisteredTool | undefined;
  list(): RegisteredTool[];
}

export const qualifiedName = (rt: RegisteredTool) => `${rt.configId}.${rt.tool.name}`;

export function resolveTool(
  registry: Registry,
  name: string,
): { tool: RegisteredTool } | { failure: ToolErrorData } {
  const exact = registry.get(name);
  if (exact) return { tool: exact };

  const all = registry.list();

  // A bare tool name is accepted when only one config has it.
  if (!name.includes(".")) {
    const matches = all.filter((rt) => rt.tool.name === name);
    if (matches.length === 1) return { tool: matches[0]! };
    if (matches.length > 1) {
      return {
        failure: toolError("ambiguous_tool", `Several configs have a tool named ${name}.`, "fix_args", {
          next: `Use one of: ${matches.slice(0, 5).map(qualifiedName).join(", ")}`,
        }),
      };
    }
  }

  const configId = name.split(".")[0]!;
  const status = statusOf(configId);
  if (status?.state === "loading") {
    return {
      failure: toolError("config_loading", `"${configId}" is still loading its tools.`, "wait", {
        next: "Wait a few seconds, then call again.",
      }),
    };
  }
  if (status?.state === "failed") {
    return {
      failure: toolError("config_failed", `"${configId}" did not load: ${status.reason ?? "unknown reason"}`, "no"),
    };
  }

  const names = all.map(qualifiedName);
  const suggestion =
    closest(name, names) ??
    closest(name, [...new Set(all.map((rt) => rt.tool.name))]);
  const full = suggestion && (suggestion.includes(".")
    ? suggestion
    : names.find((n) => n.endsWith(`.${suggestion}`)));

  return {
    failure: toolError("unknown_tool", `No tool named ${name}`, "fix_args", {
      next: full
        ? `Did you mean ${full}?`
        : "Call search with a few words describing what you want to do.",
    }),
  };
}

export function unknownConfig(registry: Registry, configId: string): ToolErrorData {
  const ids = [...new Set([...registry.list().map((rt) => rt.configId), ...allStatuses().map((s) => s.id)])];
  const suggestion = closest(configId, ids);
  return toolError("unknown_config", `No config named ${configId}`, "fix_args", {
    next: suggestion ? `Did you mean ${suggestion}?` : "Call list_configs to see the config ids.",
  });
}
