import { JSONPath } from "jsonpath-plus";
import { resolveAuth } from "../auth/index.js";
import type { HttpConnectorConfig, RegisteredTool } from "../types.js";
import type { IConnector, ConnectorResult } from "./base.js";
import { fail, fetchFailure, httpFailure } from "../lib/tool-error.js";

// ── Constants ─────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000;
const USER_AGENT = "heku/0.1.0";

const isAbsoluteUrl = (path: string): boolean => /^https?:\/\//i.test(path);

/** Joins a base URL and a path with exactly one slash between them. */
function joinUrl(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, "");
  if (path === "" || path.startsWith("/") || path.startsWith("?")) return trimmed + path;
  return `${trimmed}/${path}`;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// ── Types ─────────────────────────────────────────────────────────

interface PreparedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

// ── HTTP Connector ─────────────────────────────────────────────────

export class HttpConnector implements IConnector {
  readonly type = "http" as const;

  async execute(tool: RegisteredTool, args: Record<string, unknown>): Promise<ConnectorResult> {
    const config = tool.connectorConfig as HttpConnectorConfig;
    const req = this.buildRequest(tool, args, config);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const write = req.method !== "GET";
    try {
      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      // The timer stays armed until the body has been read.
      const text = await response.text();
      return this.mapResponse(response, text, tool, config, write);
    } catch (err) {
      return fetchFailure(err, { url: req.url, write, timeoutMs: DEFAULT_TIMEOUT_MS });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // ── Path Param Interpolation ─────────────────────────────────────

  private interpolatePath(pathTemplate: string, params: Record<string, unknown>): string {
    // Accepts both {id} and {{id}}.
    return pathTemplate.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_, double: string, single: string) => {
      const key = double ?? single;
      const val = params[key];
      if (val === undefined || val === null) {
        throw new Error(`Missing required path parameter: "${key}"`);
      }
      return encodeURIComponent(String(val));
    });
  }

  // ── Query String Construction ─────────────────────────────────────

  private buildQueryString(params: Record<string, unknown>): string {
    const entries = Object.entries(params).filter(
      ([, v]) => v !== undefined && v !== null,
    );
    if (entries.length === 0) return "";
    const qs = entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    return `?${qs}`;
  }

  // ── Body Template Interpolation ───────────────────────────────────
  // Walks a JSON template recursively. If a value is a string like
  // "{{param_name}}", it's replaced with the raw param value.
  // If a placeholder is embedded in a larger string, e.g.
  // "Hello {{name}}!", the param value is stringified and spliced in.

  private interpolateTemplate(template: unknown, params: Record<string, unknown>): unknown {
    if (typeof template === "string") {
      // Exact match: entire value is a single placeholder → inject raw value
      const exactMatch = template.match(/^\{\{(\w+)\}\}$/);
      if (exactMatch) {
        const key = exactMatch[1];
        return params[key] !== undefined ? params[key] : null;
      }
      // Embedded placeholders: replace within the string
      return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
        const val = params[key];
        if (val === undefined || val === null) return "";
        return typeof val === "object" ? JSON.stringify(val) : String(val);
      });
    }

    if (Array.isArray(template)) {
      return template.map((item) => this.interpolateTemplate(item, params));
    }

    if (template !== null && typeof template === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(template as Record<string, unknown>)) {
        result[key] = this.interpolateTemplate(val, params);
      }
      return result;
    }

    return template;
  }

  // ── Response / Error Mapping ──────────────────────────────────────

  private applyJsonPathMap(
    map: Record<string, string>,
    json: unknown,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, pathExpr] of Object.entries(map)) {
      const matches = JSONPath({ path: pathExpr, json: json as object }) as unknown[];
      result[key] = matches.length === 1 ? matches[0] : matches.length === 0 ? null : matches;
    }
    return result;
  }

  // ── Build Request ─────────────────────────────────────────────────

  private buildRequest(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    config: HttpConnectorConfig,
  ): PreparedRequest {
    const pathParams: Record<string, unknown> = {};
    const queryParams: Record<string, unknown> = {};
    const bodyParams: Record<string, unknown> = {};
    const headerParams: Record<string, string> = {};

    for (const paramDef of tool.tool.params) {
      let value = args[paramDef.name];

      // Apply defaults for missing values
      if (value === undefined && paramDef.default !== undefined) {
        value = paramDef.default;
      }

      if (value === undefined) continue;

      switch (paramDef.location) {
        case "path":
          pathParams[paramDef.name] = value;
          break;
        case "query":
          queryParams[paramDef.name] = value;
          break;
        case "body":
          bodyParams[paramDef.name] = value;
          break;
        case "header":
          headerParams[paramDef.name] = String(value);
          break;
      }
    }

    // Resolve URL. A path that is already a full URL is used as it is; otherwise
    // it goes after the tool's own base_url, or the connector's. The check is on
    // the template, so an argument can never change the host.
    const pathTemplate = tool.tool.path!;
    const interpolatedPath = this.interpolatePath(pathTemplate, pathParams);
    const target = isAbsoluteUrl(pathTemplate)
      ? interpolatedPath
      : joinUrl(tool.tool.base_url ?? config.base_url, interpolatedPath);
    const query = this.buildQueryString(queryParams);
    const url = query && target.includes("?") ? `${target}&${query.slice(1)}` : target + query;

    // Credentials go only to the connector's own host, never to a tool that
    // points somewhere else. May throw AuthNotConfiguredError.
    const sameHost = originOf(url) !== undefined && originOf(url) === originOf(config.base_url);
    const authHeaders = config.auth && sameHost ? resolveAuth(config.auth, tool.configId) : {};

    // Merge headers: auth overrides Accept; user header params override auth
    const headers: Record<string, string> = {
      "Accept": "application/json",
      "User-Agent": USER_AGENT,
      ...authHeaders,
      ...headerParams,
    };

    // Build body
    let body: string | undefined;
    if (tool.tool.method !== "GET") {
      if (tool.tool.body_template) {
        const interpolated = this.interpolateTemplate(tool.tool.body_template, bodyParams);
        body = JSON.stringify(interpolated);
        headers["Content-Type"] = "application/json";
      } else if (Object.keys(bodyParams).length > 0) {
        body = JSON.stringify(bodyParams);
        headers["Content-Type"] = "application/json";
      } else {
        // Send an empty JSON body so APIs that require one don't reject the request
        body = "{}";
        headers["Content-Type"] = "application/json";
      }
    }

    return { url, method: tool.tool.method!, headers, body };
  }

  // ── Map Response ──────────────────────────────────────────────────

  private mapResponse(
    response: Response,
    text: string,
    tool: RegisteredTool,
    config: HttpConnectorConfig,
    write: boolean,
  ): ConnectorResult {
    const status = response.status;
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = /[/+]json\b/i.test(contentType);

    let body: unknown = text;
    if (isJson && text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) {
          return fail("bad_response", `HTTP ${status} returned invalid JSON.`, write ? "check_first" : "no", {
            status,
            detail: text.slice(0, 300),
          });
        }
      }
    }

    if (response.ok) {
      if (!text.trim()) return { success: true, status, data: { ok: true, status } };
      const data = tool.tool.response_map
        ? this.applyJsonPathMap(tool.tool.response_map, body)
        : body;
      return { success: true, status, data };
    }

    const useMap = tool.tool.error_map && body !== null && typeof body === "object";
    return httpFailure(
      response,
      useMap ? this.applyJsonPathMap(tool.tool.error_map!, body) : body,
      { write, configId: tool.configId, hasAuth: !!config.auth },
    );
  }
}
