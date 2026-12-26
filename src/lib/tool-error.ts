/**
 * One shape for every failed tool call:
 *
 *   { error, message, retry, next, detail? }
 *
 * `retry` tells a model what to do without having to interpret upstream text.
 */

import type { ConnectorResult } from "../connectors/base.js";

export type Retry =
  | "fix_args"     // change the call, then retry
  | "wait"         // temporary; retry later
  | "check_first"  // a write may have gone through; look before retrying
  | "no";          // a person has to act

export interface ToolErrorData {
  error: string;
  message: string;
  retry: Retry;
  next: string;
  detail?: unknown;
}

const MAX_MESSAGE_CHARS = 300;
const MAX_DETAIL_CHARS = 700;

const DEFAULT_NEXT: Record<Retry, string> = {
  fix_args: "Correct the arguments and call again.",
  wait: "Wait a little, then call again.",
  check_first: "Check whether the change already happened before calling again.",
  no: "Do not retry. Tell the user what failed.",
};

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function capDetail(detail: unknown): unknown {
  if (detail === undefined || detail === null || detail === "") return undefined;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  if (text === "{}") return undefined;
  return text.length > MAX_DETAIL_CHARS ? clip(text, MAX_DETAIL_CHARS) : detail;
}

export function toolError(
  error: string,
  message: string,
  retry: Retry,
  extra: { next?: string; detail?: unknown } = {},
): ToolErrorData {
  const detail = capDetail(extra.detail);
  return {
    error,
    message: clip(message, MAX_MESSAGE_CHARS),
    retry,
    next: clip(extra.next ?? DEFAULT_NEXT[retry], MAX_MESSAGE_CHARS),
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function fail(
  error: string,
  message: string,
  retry: Retry,
  extra: { next?: string; detail?: unknown; status?: number } = {},
): ConnectorResult {
  return { success: false, status: extra.status ?? 0, data: toolError(error, message, retry, extra) };
}

export function isToolError(data: unknown): data is ToolErrorData {
  const d = data as Partial<ToolErrorData> | null;
  return !!d && typeof d === "object" && typeof d.error === "string" &&
    typeof d.message === "string" && typeof d.retry === "string" && typeof d.next === "string";
}

/** Bring any connector's failure payload into the standard shape. */
export function normalizeFailure(data: unknown, fallbackRetry: Retry): ToolErrorData {
  if (isToolError(data)) return data;

  if (typeof data === "string") {
    return toolError("tool_failed", data || "The tool failed without a message.", fallbackRetry);
  }

  const d = (data ?? {}) as Record<string, unknown>;
  const message = [d.error, d.message].find((v): v is string => typeof v === "string" && v.length > 0);
  const rest = Object.fromEntries(
    Object.entries(d).filter(([k, v]) => k !== "error" && k !== "message" && v !== message),
  );
  return toolError("tool_failed", message ?? "The tool failed.", fallbackRetry, { detail: rest });
}

// ── Network failures ──────────────────────────────────────────────

const TLS_CODES = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/;

/** Explain a rejected fetch(). `write` means the request may have had side effects. */
export function fetchFailure(
  err: unknown,
  opts: { url: string; write: boolean; timeoutMs: number },
): ConnectorResult {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const code = e.cause?.code ?? "";
  let host = opts.url;
  try { host = new URL(opts.url).host; } catch { /* keep the raw value */ }

  if (e.name === "AbortError" || e.name === "TimeoutError") {
    return fail(
      "timeout",
      `No complete response from ${host} within ${opts.timeoutMs / 1000}s.`,
      opts.write ? "check_first" : "wait",
    );
  }
  if (code === "ECONNREFUSED") {
    return fail("connection_refused", `Nothing is accepting connections at ${host}.`, "wait", {
      next: "Retry once. If it still fails, tell the user the service is down.",
    });
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return fail("unknown_host", `Could not resolve the host ${host}.`, code === "EAI_AGAIN" ? "wait" : "no");
  }
  if (TLS_CODES.test(code)) {
    return fail("tls_error", `TLS to ${host} failed (${code}).`, "no");
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT") {
    return fail("timeout", `Could not connect to ${host} in time.`, "wait");
  }
  return fail(
    "network_error",
    `Request to ${host} failed: ${code || e.cause?.message || e.message}.`,
    opts.write ? "check_first" : "wait",
  );
}

// ── HTTP error responses ──────────────────────────────────────────

function htmlSummary(body: string): string | undefined {
  const match = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? clip(match[1]!.replace(/\s+/g, " ").trim(), 120) : undefined;
}

export function looksLikeHtml(body: unknown): body is string {
  return typeof body === "string" && /^\s*<(!doctype html|html)/i.test(body);
}

export function httpFailure(
  response: { status: number; statusText: string; headers: { get(name: string): string | null } },
  body: unknown,
  opts: { write: boolean; configId: string; hasAuth: boolean },
): ConnectorResult {
  const status = response.status;
  const title = looksLikeHtml(body) ? htmlSummary(body) : undefined;
  const detail = looksLikeHtml(body) ? title : body;
  const message = `HTTP ${status}${response.statusText ? ` ${response.statusText}` : ""}`;
  const make = (error: string, retry: Retry, next?: string, msg = message) =>
    fail(error, msg, retry, { detail, status, ...(next ? { next } : {}) });

  if (status === 401 || status === 403) {
    if (!opts.hasAuth) {
      return make(
        "auth_missing", "no",
        `Tell the user that "${opts.configId}" needs an auth block in its config.`,
        `${message}: no auth configured for "${opts.configId}".`,
      );
    }
    return make(
      status === 401 ? "auth_failed" : "forbidden", "no",
      status === 401
        ? `Tell the user to run: heku auth setup ${opts.configId}`
        : "Tell the user the credential lacks permission for this action.",
    );
  }
  if (status === 429) {
    const after = response.headers.get("retry-after");
    const seconds = after && /^\d+$/.test(after) ? Number(after) : undefined;
    return make(
      "rate_limited", "wait",
      seconds !== undefined ? `Wait ${seconds}s, then call again.` : after ? `Retry after ${after}.` : undefined,
    );
  }
  if (status === 408 || status >= 500) {
    // 503 means the request was turned away; other server errors may follow a write.
    const retry: Retry = status !== 503 && opts.write ? "check_first" : "wait";
    return make("server_error", retry);
  }
  return make(
    status === 404 ? "not_found" : "request_rejected",
    "fix_args",
    status === 404 ? "Check the IDs and names you passed." : undefined,
  );
}
