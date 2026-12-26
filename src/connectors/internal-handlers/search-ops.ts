/**
 * search — ranked, compact matches. Each one carries just enough to call it:
 * the qualified name, one line of description and an argument signature.
 * Passing an exact tool name returns that tool in more detail.
 */

import type { ConnectorResult } from "../base.js";
import type { InternalContext } from "../internal.js";
import type { RegisteredTool } from "../../types.js";
import { fail } from "../../lib/tool-error.js";
import { rankTools } from "../../lib/rank-tools.js";
import { renderArgs, summarize } from "../../lib/tool-signature.js";
import { qualifiedName, unknownConfig } from "../../lib/resolve-tool.js";
import { statusOf } from "../../lib/config-status.js";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

export interface ToolSummary {
  tool: string;
  about: string;
  args?: string;
}

export function summarizeTool(
  rt: RegisteredTool,
  size: { about: number; args: number; depth: number } = { about: 110, args: 240, depth: 1 },
): ToolSummary {
  const args = renderArgs(rt.tool.params, { depth: size.depth, maxChars: size.args });
  return {
    tool: qualifiedName(rt),
    about: summarize(rt.tool.description || rt.tool.name, size.about),
    ...(args ? { args } : {}),
  };
}

export const describeTool = (rt: RegisteredTool): ToolSummary =>
  summarizeTool(rt, { about: 600, args: 3000, depth: 3 });

export function toInteger(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(value ?? fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export async function handleSearch(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const query = (args.query as string | undefined)?.trim() ?? "";
  const configFilter = args.config as string | undefined;
  const limit = toInteger(args.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);

  if (!query && !configFilter) {
    return fail("invalid_args", "Provide a query, a config, or both.", "fix_args");
  }

  let candidates = ctx.registry.list();
  if (configFilter) {
    const exact = candidates.filter((rt) => rt.configId === configFilter);
    candidates = exact.length > 0 ? exact : candidates.filter((rt) => rt.configId.includes(configFilter));
    if (candidates.length === 0) {
      const status = statusOf(configFilter);
      if (status?.state === "loading") {
        return fail("config_loading", `"${configFilter}" is still loading its tools.`, "wait");
      }
      if (status?.state === "failed") {
        return fail("config_failed", `"${configFilter}" did not load: ${status.reason}`, "no");
      }
      return { success: false, data: unknownConfig(ctx.registry, configFilter) };
    }
  }

  // An exact tool name gets the detailed view of that one tool.
  if (query && !/\s/.test(query)) {
    const wanted = query.toLowerCase();
    const exact = candidates.filter(
      (rt) => qualifiedName(rt).toLowerCase() === wanted || rt.tool.name.toLowerCase() === wanted,
    );
    if (exact.length === 1) {
      return { success: true, data: { matches: [describeTool(exact[0]!)] } };
    }
  }

  const ranked = query ? rankTools(candidates, query) : candidates;
  if (ranked.length === 0) {
    return {
      success: true,
      data: {
        matches: [],
        next: "Try fewer or broader words, or call list_configs to see what is available.",
      },
    };
  }

  return {
    success: true,
    data: {
      matches: ranked.slice(0, limit).map((rt) => summarizeTool(rt)),
      ...(ranked.length > limit ? { more: ranked.length - limit } : {}),
    },
  };
}
