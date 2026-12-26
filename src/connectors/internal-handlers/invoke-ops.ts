/**
 * invoke handler — proxy-execute any registered tool by qualified name.
 *
 * This is the execution bridge for the discover → execute workflow:
 *   heku.search("weather") → finds open-meteo-http.get_forecast
 *   heku.invoke({ tool: "open-meteo-http.get_forecast", args: { ... } }) → live data
 *
 * The handler resolves the target tool from the registry and delegates to
 * execute(), which routes through the correct connector (http, cli, mcp, etc.).
 */

import { execute } from "../../executor.js";
import type { ConnectorResult } from "../base.js";
import type { InternalContext } from "../internal.js";
import { fail } from "../../lib/tool-error.js";
import { resolveTool } from "../../lib/resolve-tool.js";

export async function handleInvoke(
  ctx: InternalContext,
  args: Record<string, unknown>,
): Promise<ConnectorResult> {
  const toolName = args.tool as string | undefined;
  if (!toolName || typeof toolName !== "string") {
    return fail("invalid_args", "\"tool\" is required.", "fix_args", {
      next: 'Call it as {"tool":"config.tool_name","args":{...}}',
    });
  }

  const toolArgs = (args.args ?? {}) as Record<string, unknown>;
  if (typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
    return fail("invalid_args", "\"args\" must be an object.", "fix_args");
  }

  const found = resolveTool(ctx.registry, toolName);
  if ("failure" in found) return { success: false, data: found.failure };

  if (found.tool.configId === "heku" && found.tool.tool.name === "invoke") {
    return fail("invalid_args", "invoke cannot call itself.", "fix_args", {
      next: "Pass the target tool's name as \"tool\".",
    });
  }

  // Delegate to executor — same path as a direct tool/call from the client.
  // CallerContext is omitted (internal call, no transport/session metadata).
  return execute(found.tool, toolArgs);
}
