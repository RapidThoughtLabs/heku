import { getRateLimiter } from "./rate-limiter.js";
import { AuthNotConfiguredError } from "./auth/errors.js";
import { connectorRegistry } from "./connectors/registry.js";
import { validateArgs, type StructuredError } from "./connectors/validation.js";
import { stripResponse } from "./lib/strip-response.js";
import { capResponse, DEFAULT_MAX_RESPONSE_CHARS } from "./lib/cap-response.js";
import { log } from "./lib/logger.js";
import { BLOCKED_WHEN_LOCKED, getServerSettings } from "./lib/server-settings.js";
import { clip, fail, normalizeFailure, type Retry } from "./lib/tool-error.js";
import { renderArgs } from "./lib/tool-signature.js";
import type { RegisteredTool, CallerContext } from "./types.js";
import type { ConnectorResult } from "./connectors/base.js";

export async function execute(
  tool: RegisteredTool,
  args: Record<string, unknown>,
  caller?: CallerContext,
): Promise<ConnectorResult> {
  const toolName = `${tool.configId}.${tool.tool.name}`;
  const start = Date.now();
  const logged = {
    tool: toolName,
    configId: tool.configId,
    requestId: caller?.requestId,
    caller: formatCaller(caller),
    callerCtx: caller,
  };
  const finish = (result: ConnectorResult, error?: string): ConnectorResult => {
    log.toolCallEnd({
      ...logged,
      duration_ms: Date.now() - start,
      success: result.success,
      ...(error ? { error } : {}),
    });
    return result;
  };

  if (toolName === "heku.invoke") args = parseStringArgs(args);

  log.toolCallStart({ ...logged, args });

  // Config Write Lock. Checked here because every call path ends up here.
  if (BLOCKED_WHEN_LOCKED.has(toolName) && getServerSettings().configWriteLock) {
    console.error(`[executor] WRITE LOCK blocked: ${toolName}`);
    return finish(
      fail("write_locked", `Config Write Lock is on, so ${toolName} is blocked.`, "no", {
        next: "Ask the user to turn off Config Write Lock in heku settings.",
      }),
      "write_locked",
    );
  }

  try {
    getRateLimiter().check(tool.configId);
  } catch (err) {
    const message = (err as Error).message;
    return finish(fail("rate_limited", message, "wait"), message);
  }

  try {
    if (tool.tool.validate_input !== false) {
      const invalid = checkArgs(tool, args);
      if (invalid) return finish(invalid, (invalid.data as { message: string }).message);
    }

    const connector = connectorRegistry.get(tool.connectorConfig.type);
    const result = await connector.execute(tool, args);

    // invoke returns another tool's result, which has already been shaped.
    if (toolName === "heku.invoke") return finish(result);

    if (!result.success) {
      const failure = normalizeFailure(result.data, fallbackRetry(tool));
      return finish({ ...result, data: failure }, failure.message);
    }

    return finish({ ...result, data: shapeSuccess(tool, result.data) });
  } catch (err) {
    const message = (err as Error).message;

    if (err instanceof AuthNotConfiguredError) {
      return finish(
        fail("auth_missing", `Auth not configured for "${err.configId}": missing ${err.missingVars.join(", ")}`, "no", {
          next: `Tell the user to run: heku auth setup ${err.configId}`,
        }),
        message,
      );
    }

    if (message.includes("driver not installed")) {
      return finish(fail("driver_missing", message, "no"), message);
    }

    return finish(fail("tool_failed", message, fallbackRetry(tool)), message);
  }
}

// ── Arguments ─────────────────────────────────────────────────────

function parseStringArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args["args"] !== "string") return args;
  try {
    const parsed: unknown = JSON.parse(args["args"]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...args, args: parsed };
  } catch { /* left as a string; validation explains */ }
  return args;
}

/** Connectors whose hand-written tools may pass arguments through undeclared. */
const OPEN_WHEN_NO_PARAMS = new Set(["mcp", "graphql", "grpc"]);

function acceptedArgs(tool: RegisteredTool): Set<string> {
  const names = new Set(tool.tool.params.map((p) => p.name));
  // CLI and file templates read args by placeholder, declared or not.
  const { command, args_template, stdin_template, path_template, content_template } = tool.tool;
  const templates = [command, ...(args_template ?? []), stdin_template, path_template, content_template];
  for (const template of templates) {
    for (const match of (template ?? "").matchAll(/\{\{(\w+)\}\}/g)) names.add(match[1]!);
  }
  return names;
}

function describeError(e: StructuredError): string {
  const got = e.got === undefined ? "" : `, got ${clip(JSON.stringify(e.got), 40)}`;
  if (e.issue === "missing_required") return `${e.path} is required`;
  if (e.issue === "wrong_type") return `${e.path} must be ${e.expected}${got}`;
  if (e.issue === "invalid_enum") return `${e.path} must be one of ${clip(e.expected ?? "", 120)}${got}`;
  return `${e.path}: ${e.issue}${e.expected ? ` (${e.expected})` : ""}`;
}

function checkArgs(tool: RegisteredTool, args: Record<string, unknown>): ConnectorResult | null {
  const name = `${tool.configId}.${tool.tool.name}`;
  const signature = () =>
    tool.tool.params.length
      ? `${name} takes: ${renderArgs(tool.tool.params, { depth: 1, maxChars: 260 })}`
      : `${name} takes no arguments.`;

  const open = tool.tool.params.length === 0 && OPEN_WHEN_NO_PARAMS.has(tool.connectorConfig.type);
  const accepted = acceptedArgs(tool);
  const unknown = open ? [] : Object.keys(args).filter((k) => !accepted.has(k));

  if (unknown.length) {
    const flattened = name === "heku.invoke";
    return fail(
      "invalid_args",
      flattened
        ? `Unknown argument ${clip(unknown.join(", "), 120)}. The target tool's arguments go inside "args".`
        : `Unknown argument ${clip(unknown.join(", "), 120)}.`,
      "fix_args",
      { next: flattened ? 'Call it as {"tool":"config.tool_name","args":{...}}' : signature() },
    );
  }

  const v = validateArgs(tool, args);
  if (v.valid) return null;
  return fail("invalid_args", v.errors.slice(0, 5).map(describeError).join("; "), "fix_args", {
    next: signature(),
  });
}

// ── Results ───────────────────────────────────────────────────────

/** Whether a failed call could have changed something. Unknown counts as yes. */
export function isWrite(tool: RegisteredTool): boolean {
  const t = tool.tool;
  switch (tool.connectorConfig.type) {
    case "http": return t.method !== "GET";
    case "graphql": return /^\s*mutation\b/i.test(t.query ?? "");
    case "sql": return !/^\s*select\b/i.test(t.sql ?? "");
    case "file": return t.operation !== "read" && t.operation !== "list";
    case "mongodb": return /^(insert|update|delete)/.test(t.operation ?? "");
    case "grpc": return !/^(get|list)/i.test(t.rpc_method ?? "");
    case "internal": return false;
    default: return true;
  }
}

/** For failures no connector classified. */
function fallbackRetry(tool: RegisteredTool): Retry {
  if (isWrite(tool)) return "check_first";
  // For heku's own tools and database reads, the arguments are the usual cause.
  return ["internal", "sql", "mongodb"].includes(tool.connectorConfig.type) ? "fix_args" : "no";
}

function isEmptyObject(v: unknown): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;
}

/** Trim the response without ever turning an answer into a bare `{}`. */
function shapeSuccess(tool: RegisteredTool, raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === "" || isEmptyObject(raw)) return { ok: true };
  let data = stripResponse(raw);
  // Everything was null: the nulls are the answer.
  if (isEmptyObject(data)) data = raw;
  return capResponse(data, tool.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS);
}

function formatCaller(ctx?: CallerContext): string | undefined {
  if (!ctx) return undefined;
  const parts = [ctx.requestId.slice(0, 8), ctx.transport];
  if (ctx.agentId)   parts.push(`agent:${ctx.agentId}`);
  if (ctx.chatId)    parts.push(`chat:${ctx.chatId}`);
  if (ctx.sessionId) parts.push(`session:${ctx.sessionId}`);
  if (ctx.source)    parts.push(`src:${ctx.source}`);
  if (ctx.ip)        parts.push(ctx.ip);
  return parts.join(" | ");
}

