import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { McpConnectorConfig, ToolOverlay, RegisteredTool, ToolDef, ParamDef } from "../types.js";
import { VERSION } from "../lib/version.js";
import { schemaToParam } from "../lib/schema.js";
import type { IConnector, ConnectorResult } from "./base.js";
import { runInstall } from "../lib/install-runner.js";
import { fingerprintInstall, readSentinel, writeSentinel } from "../lib/install-state.js";
import { buildChildEnv } from "../lib/env-store.js";
import { getServerSettings } from "../lib/server-settings.js";
import { setRuntimeState } from "../lifecycle/pipeline.js";
import { fail } from "../lib/tool-error.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

/** ConfigIds the connector recently wrote to disk — watcher imports this to skip self-triggered hot-reloads. */
export const recentlySelfWrote = new Set<string>();

interface McpChild {
  client: Client;
  configId: string;
  tools: ToolDef[];
  overlays: Record<string, ToolOverlay>;
  transport: "stdio" | "sse";
}

export class McpConnector implements IConnector {
  readonly type = "mcp" as const;

  private children = new Map<string, McpChild>();
  async execute(tool: RegisteredTool, args: Record<string, unknown>): Promise<ConnectorResult> {
    const child = this.children.get(tool.configId);
    if (!child) {
      return fail("not_connected", `The MCP server "${tool.configId}" is not connected.`, "no", {
        next: "Call list_configs to see why, and tell the user.",
      });
    }

    try {
      const result = await child.client.callTool({
        name: tool.tool.name,
        arguments: args,
      });

      // Unwrap the MCP CallToolResult envelope so the LLM receives the actual
      // content rather than a nested { content: [...], isError: bool } blob.
      const content = result.content as Array<{ type: string; text?: string }>;
      const texts = content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text);

      let data: unknown;
      if (texts.length === 1) {
        // Single text block — try to parse as JSON, fall back to plain string
        try { data = JSON.parse(texts[0]!); } catch { data = texts[0]; }
      } else if (texts.length > 1) {
        data = texts.join("\n");
      } else {
        // No text content (image/resource blocks) — return the raw content array
        data = result.content;
      }

      if (result.isError) {
        const text = typeof data === "string" ? data : undefined;
        return text
          ? fail("tool_failed", text, "check_first", { detail: text.length > 300 ? text : undefined })
          : { success: false, data };
      }
      return { success: true, data };
    } catch (err) {
      const message = (err as Error).message;
      // -32602 is the protocol's "invalid params": nothing ran.
      const badParams = (err as { code?: number }).code === -32602;
      return fail("mcp_error", message, badParams ? "fix_args" : "check_first");
    }
  }

  async teardown(): Promise<void> {
    for (const [id, child] of this.children) {
      try {
        await child.client.close();
        console.error(`[mcp-connector] Disconnected: ${id}`);
      } catch {
        // already dead
      }
    }
    this.children.clear();
  }

  /** Returns tools built from overlays — the curated semantic layer the LLM sees. */
  getDiscoveredTools(configId: string): ToolDef[] {
    const child = this.children.get(configId);
    if (!child) return [];
    return Object.entries(child.overlays).map(([name, ov]) => ({
      name,
      description: ov.description ?? "",
      params: ov.params ?? [],
    }));
  }

  // ── Public lifecycle methods (used by the pipeline) ──────────────

  /** Run the install step for a config (fingerprint-idempotent). Returns the log tail. */
  async runInstallForConfig(configId: string, config: McpConnectorConfig): Promise<{ logTail: string[] }> {
    if (!config.install_command) return { logTail: [] };

    const fp = fingerprintInstall(config);
    const sentinel = readSentinel(configId);
    if (sentinel?.fingerprint === fp) {
      console.error(`[mcp-install:${configId}] already installed (fingerprint match)`);
      return { logTail: sentinel.install_log_tail };
    }

    if (config.install_check_command) {
      const probe = await runInstall({
        configId,
        command: config.install_check_command,
        timeoutMs: 30_000,
        env: buildChildEnv(configId),
      });
      if (probe.success) {
        writeSentinel({
          config_id: configId,
          fingerprint: fp,
          installed_at: new Date().toISOString(),
          install_log_tail: [],
          exit_code: 0,
        });
        console.error(`[mcp-install:${configId}] check command passed — skipping install`);
        return { logTail: [] };
      }
    }

    console.error(`[mcp-install:${configId}] starting install: ${config.install_command}`);
    const result = await runInstall({
      configId,
      command: config.install_command!,
      args: config.install_args,
      cwd: config.install_cwd,
      env: buildChildEnv(configId, config.install_env),
      timeoutMs: config.install_timeout_ms ?? 600_000,
      onLine: (line, stream) => {
        console.error(`[mcp-install:${configId}] ${stream === "stderr" ? "!" : ">"} ${line}`);
      },
    });

    if (!result.success) {
      throw new Error(
        `[mcp-install:${configId}] install failed (exit ${result.exitCode}, ${result.durationMs}ms)\n` +
        `Last output:\n${result.logTail.join("\n")}`,
      );
    }

    writeSentinel({
      config_id: configId,
      fingerprint: fp,
      installed_at: new Date().toISOString(),
      install_log_tail: result.logTail,
      exit_code: 0,
    });
    console.error(`[mcp-install:${configId}] install complete (${result.durationMs}ms)`);
    return { logTail: result.logTail };
  }

  /** Connect (or reconnect) to an MCP server. Does NOT run install — caller's responsibility. */
  async connectConfig(configId: string, config: McpConnectorConfig, filePath?: string): Promise<void> {
    // Disconnect any existing connection first
    await this.disconnectConfig(configId);

    let transport;
    if (config.transport === "stdio") {
      transport = new StdioClientTransport({
        command: config.command!,
        args: config.args,
        env: buildChildEnv(configId, config.env),
      });
    } else {
      transport = new SSEClientTransport(new URL(config.url!));
    }

    const client = new Client({ name: "heku", version: VERSION }, {});
    const timeout = config.connect_timeout_ms ?? DEFAULT_CONNECT_TIMEOUT_MS;
    let toolsResult: Awaited<ReturnType<Client["listTools"]>>;
    try {
      await client.connect(transport, { timeout });
      toolsResult = await client.listTools(undefined, { timeout });
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    const rawTools: ToolDef[] = toolsResult.tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      params: this.schemaToParams(t.inputSchema, configId),
    }));

    // Read existing overlays so user edits survive reconnects
    let existingOverlays: Record<string, ToolOverlay> = {};
    if (filePath && fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
        if (raw.overlays && typeof raw.overlays === "object" && !Array.isArray(raw.overlays)) {
          existingOverlays = raw.overlays as Record<string, ToolOverlay>;
        }
      } catch {
        // ignore — start fresh
      }
    }

    // Reconcile overlays
    const reconciledOverlays: Record<string, ToolOverlay> = {};
    for (const tool of rawTools) {
      reconciledOverlays[tool.name] = existingOverlays[tool.name] ?? {
        description: tool.description,
        params: tool.params,
      };
    }

    // Write tools[] + overlays back to disk
    if (filePath) {
      try {
        let fileJson: Record<string, unknown> = {};
        if (fs.existsSync(filePath)) {
          fileJson = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
        }
        fileJson.tools    = rawTools;
        fileJson.overlays = reconciledOverlays;

        recentlySelfWrote.add(configId);
        fs.writeFileSync(filePath, JSON.stringify(fileJson, null, 2) + "\n", "utf-8");
      } catch (err) {
        console.error(`[mcp-connector] Failed to persist overlays for "${configId}":`, (err as Error).message);
        recentlySelfWrote.delete(configId);
      }
    }

    this.children.set(configId, {
      client,
      configId,
      tools: rawTools,
      overlays: reconciledOverlays,
      transport: config.transport,
    });
    console.error(`[mcp-connector] Connected: ${configId} (${rawTools.length} tools)`);
  }

  /** Gracefully disconnect a single MCP child without touching the registry. */
  async disconnectConfig(configId: string): Promise<void> {
    const child = this.children.get(configId);
    if (!child) return;
    try {
      await child.client.close();
      console.error(`[mcp-connector] Disconnected: ${configId}`);
    } catch {
      // already dead
    }
    this.children.delete(configId);
  }

  // ── Internal ──────────────────────────────────────────────────────

  /** Used at startup: checks settings/active, runs install, connects. */
  async startConfig(configId: string, config: McpConnectorConfig, filePath?: string): Promise<void> {
    const settings = getServerSettings();

    // Skip inactive configs — park in installed state
    if (config.active === false) {
      setRuntimeState(configId, { id: configId, state: "installed", userStopped: false, parkReason: "inactive" });
      console.error(`[mcp-connector] Skipping "${configId}": inactive`);
      return;
    }

    // blockAutoInstall: skip install and park in idle
    if (settings.blockAutoInstall && config.install_command && config.transport === "stdio") {
      setRuntimeState(configId, {
        id: configId,
        state: "idle",
        userStopped: false,
        lastError: "auto-install blocked",
        parkReason: "auto-install blocked",
      });
      console.error(`[mcp-connector] Skipping install "${configId}": blockAutoInstall=true`);
      return;
    }

    // Run install if configured
    if (config.transport === "stdio" && config.install_command) {
      setRuntimeState(configId, { id: configId, state: "installing", userStopped: false });
      try {
        const { logTail } = await this.runInstallForConfig(configId, config);
        setRuntimeState(configId, { state: "installed", installLogTail: logTail });
      } catch (err) {
        setRuntimeState(configId, { state: "error", lastError: (err as Error).message });
        throw err;
      }
    } else {
      setRuntimeState(configId, { id: configId, state: "installed", userStopped: false });
    }

    // blockAutoStart: install but park — don't spawn
    if (settings.blockAutoStart) {
      setRuntimeState(configId, { parkReason: "auto-start blocked" });
      console.error(`[mcp-connector] Parking "${configId}": blockAutoStart=true`);
      return;
    }

    // Connect
    setRuntimeState(configId, { state: "starting" });
    await this.connectConfig(configId, config, filePath);
    setRuntimeState(configId, { state: "running" });
  }

  private schemaToParams(schema: unknown, configId: string = ""): ParamDef[] {
    if (!schema || typeof schema !== "object") return [];
    const s = schema as Record<string, unknown>;
    const properties = s.properties as Record<string, unknown> | undefined;
    if (!properties) return [];

    const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
    return Object.entries(properties)
      .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))
      .map(([name, v]) =>
        schemaToParam(name, v as Record<string, unknown>, required.has(name), 0, configId, name),
      );
  }
}
