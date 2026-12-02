import { createInterface } from "node:readline";
import { asHcpError, errorPayload, HcpError } from "./errors.js";
import { readFileText, writeNdjson, writeText, writeTextFile } from "./io.js";
import {
  applyPlan,
  cancelOperation,
  createPlan,
  discoverSessions,
  getStatus,
  readSession,
  resumeOperation,
  rollbackOperation,
  verifyOperation,
} from "./operations.js";
import { terminalOperationStates } from "./core.js";
import { CLI_VERSION } from "./cli.js";
import type { HarnessService, JsonObject, SessionDocument, TransferPlan } from "./types.js";

export interface McpServerOptions {
  service: HarnessService;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

const OBJECT_SCHEMA: JsonObject = { type: "object", additionalProperties: true };

function stringSchema(description: string): JsonObject {
  return { type: "string", description };
}

function booleanSchema(description: string): JsonObject {
  return { type: "boolean", description };
}

function objectWith(properties: Record<string, JsonObject>, required: string[] = []): JsonObject {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

export const MCP_TOOLS: ToolDefinition[] = [
  {
    name: "hcp_discover",
    description: "Discover sessions exposed by a HarnessBridge plugin.",
    inputSchema: objectWith(
      {
        plugin: stringSchema("Plugin id"),
        cwd: stringSchema("Optional working directory filter"),
      },
      ["plugin"],
    ),
  },
  {
    name: "hcp_read",
    description: "Read one native session and return its HCP-1 IR document.",
    inputSchema: objectWith(
      {
        plugin: stringSchema("Source plugin id"),
        session: stringSchema("Native session id"),
        cwd: stringSchema("Optional working directory"),
        out: stringSchema("Optional output file path"),
      },
      ["plugin", "session"],
    ),
  },
  {
    name: "hcp_plan",
    description: "Create a transfer plan from an IR object or IR JSON file.",
    inputSchema: objectWith(
      {
        source: stringSchema("Source plugin id"),
        target: stringSchema("Target plugin id"),
        input: {
          oneOf: [stringSchema("IR JSON file path"), OBJECT_SCHEMA],
          description: "IR document or path to an IR JSON file",
        },
        dryRun: booleanSchema("Generate a dry-run plan"),
      },
      ["source", "target", "input"],
    ),
  },
  {
    name: "hcp_apply",
    description: "Apply a transfer plan. Set yes=true to confirm native writes.",
    inputSchema: objectWith(
      {
        plan: {
          oneOf: [stringSchema("Plan JSON file path"), OBJECT_SCHEMA],
          description: "Transfer plan object or path to a plan JSON file",
        },
        yes: booleanSchema("Explicit confirmation for native writes"),
        nonInteractive: booleanSchema("Never prompt; missing confirmation returns exit code 2"),
        dryRun: booleanSchema("Simulate apply without native writes"),
      },
      ["plan"],
    ),
  },
  {
    name: "hcp_status",
    description: "Read operation status, optionally waiting for a terminal state.",
    inputSchema: objectWith(
      {
        operationId: stringSchema("Operation id"),
        watch: booleanSchema("Wait until the operation reaches a terminal state"),
      },
      ["operationId"],
    ),
  },
  {
    name: "hcp_verify",
    description: "Verify a completed operation by reading back its target.",
    inputSchema: objectWith({ operationId: stringSchema("Operation id") }, ["operationId"]),
  },
  {
    name: "hcp_rollback",
    description: "Rollback an operation. Set yes=true to confirm.",
    inputSchema: objectWith(
      {
        operationId: stringSchema("Operation id"),
        yes: booleanSchema("Explicit rollback confirmation"),
      },
      ["operationId"],
    ),
  },
  {
    name: "hcp_resume",
    description: "Build a native or handoff resume plan for an operation.",
    inputSchema: objectWith(
      {
        operationId: stringSchema("Operation id"),
        mode: { type: "string", enum: ["native", "handoff"] },
        dryRun: booleanSchema("Do not invoke a launcher"),
      },
      ["operationId"],
    ),
  },
  {
    name: "hcp_cancel",
    description: "Cancel an operation.",
    inputSchema: objectWith({ operationId: stringSchema("Operation id") }, ["operationId"]),
  },
];

function requireString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new HcpError("INVALID_ARGUMENT", `${key} is required`);
  }
  return value;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HcpError("INVALID_ARGUMENT", `${key} must be a boolean`);
  return value;
}

async function jsonArgument(value: unknown, label: string): Promise<unknown> {
  if (typeof value === "string") {
    if (!value) throw new HcpError("INVALID_ARGUMENT", `${label} is required`);
    const text = await readFileText(value);
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new HcpError("INVALID_ARGUMENT", `${label} file must contain valid JSON`, { cause: error });
    }
  }
  if (value && typeof value === "object") return value;
  throw new HcpError("INVALID_ARGUMENT", `${label} must be an object or JSON file path`);
}

async function waitForTerminal(service: HarnessService, operationId: string) {
  for (;;) {
    const operation = await getStatus(service, operationId);
    if (terminalOperationStates.has(operation.state)) return operation;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function executeMcpTool(
  service: HarnessService,
  name: string,
  rawArgs: unknown,
): Promise<JsonObject> {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new HcpError("INVALID_ARGUMENT", "Tool arguments must be an object");
  }
  const args = rawArgs as JsonObject;
  switch (name) {
    case "hcp_discover":
      return await discoverSessions(service, {
        plugin: requireString(args, "plugin"),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      }) as unknown as JsonObject;
    case "hcp_read": {
      const ir = await readSession(service, {
        plugin: requireString(args, "plugin"),
        session: requireString(args, "session"),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      });
      if (typeof args.out === "string" && args.out) {
        await writeTextFile(args.out, `${JSON.stringify(ir, null, 2)}\n`);
      }
      return ir as unknown as JsonObject;
    }
    case "hcp_plan": {
      const input = await jsonArgument(args.input, "input") as SessionDocument;
      return await createPlan(service, {
        source: requireString(args, "source"),
        target: requireString(args, "target"),
        input,
        dryRun: optionalBoolean(args, "dryRun"),
      }) as unknown as JsonObject;
    }
    case "hcp_apply": {
      const plan = await jsonArgument(args.plan, "plan") as TransferPlan;
      return await applyPlan(service, {
        plan,
        yes: optionalBoolean(args, "yes"),
        nonInteractive: optionalBoolean(args, "nonInteractive") ?? true,
        dryRun: optionalBoolean(args, "dryRun"),
      }) as unknown as JsonObject;
    }
    case "hcp_status": {
      const operationId = requireString(args, "operationId");
      if (optionalBoolean(args, "watch")) return await waitForTerminal(service, operationId) as unknown as JsonObject;
      return await getStatus(service, operationId) as unknown as JsonObject;
    }
    case "hcp_verify":
      return await verifyOperation(service, requireString(args, "operationId")) as unknown as JsonObject;
    case "hcp_rollback":
      return await rollbackOperation(service, requireString(args, "operationId"), {
        yes: optionalBoolean(args, "yes"),
      }) as unknown as JsonObject;
    case "hcp_resume": {
      if (args.mode !== undefined && args.mode !== "native" && args.mode !== "handoff") {
        throw new HcpError("INVALID_ARGUMENT", "mode must be native or handoff");
      }
      return await resumeOperation(service, {
        operationId: requireString(args, "operationId"),
        mode: args.mode,
        dryRun: optionalBoolean(args, "dryRun"),
      }) as unknown as JsonObject;
    }
    case "hcp_cancel":
      return await cancelOperation(service, requireString(args, "operationId")) as unknown as JsonObject;
    default:
      throw new HcpError("INVALID_ARGUMENT", `Unknown MCP tool: ${name}`);
  }
}

function rpcError(id: unknown, code: number, message: string, data?: JsonObject): JsonObject {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data ? { data } : {}) },
  };
}

function isRequest(value: JsonRpcRequest): boolean {
  return value.jsonrpc === "2.0" && typeof value.method === "string";
}

export async function startMcpServer(options: McpServerOptions): Promise<void> {
  const { service, stdin, stdout, stderr } = options;
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(line) as JsonRpcRequest;
      } catch {
        await writeNdjson(stdout, rpcError(null, -32700, "Parse error"));
        continue;
      }
      if (!isRequest(request)) {
        await writeNdjson(stdout, rpcError(request.id, -32600, "Invalid Request"));
        continue;
      }
      const hasId = Object.prototype.hasOwnProperty.call(request, "id");
      const method = request.method as string;
      const params = request.params && typeof request.params === "object" ? (request.params as JsonObject) : {};

      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        continue;
      }
      if (method === "initialize") {
        if (!hasId) continue;
        const protocolVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        await writeNdjson(stdout, {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "@harnessbridge/cli", version: CLI_VERSION },
            instructions: "HarnessBridge HCP-1 tools. Native writes require explicit yes=true.",
          },
        });
        continue;
      }
      if (method === "ping") {
        if (hasId) await writeNdjson(stdout, { jsonrpc: "2.0", id: request.id, result: {} });
        continue;
      }
      if (method === "tools/list") {
        if (!hasId) continue;
        await writeNdjson(stdout, { jsonrpc: "2.0", id: request.id, result: { tools: MCP_TOOLS } });
        continue;
      }
      if (method === "tools/call") {
        if (!hasId) continue;
        if (typeof params.name !== "string" || !MCP_TOOLS.some((tool) => tool.name === params.name)) {
          await writeNdjson(stdout, rpcError(request.id, -32602, "Unknown or missing tool name"));
          continue;
        }
        try {
          const result = await executeMcpTool(service, params.name, params.arguments ?? {});
          await writeNdjson(stdout, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result) }],
              structuredContent: result,
              isError: false,
            },
          });
        } catch (error) {
          const hcpError = asHcpError(error);
          const payload = errorPayload(hcpError);
          await writeNdjson(stdout, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: true,
            },
          });
        }
        continue;
      }
      if (method === "shutdown") {
        if (hasId) await writeNdjson(stdout, { jsonrpc: "2.0", id: request.id, result: null });
        continue;
      }
      if (method === "exit") {
        rl.close();
        break;
      }
      if (hasId) await writeNdjson(stdout, rpcError(request.id, -32601, `Method not found: ${method}`));
    }
  } catch (error) {
    await writeText(stderr, `MCP server error: ${(error as Error).message}\n`);
    throw error;
  } finally {
    rl.close();
  }
}
