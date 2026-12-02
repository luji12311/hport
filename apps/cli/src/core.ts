import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HarnessBridge } from "@harnessbridge/core";
import { FileAssetClient } from "@harnessbridge/plugin-sdk";
import { HcpError } from "./errors.js";
import type {
  ApplyInput,
  AssetIR,
  DegradationIR,
  DiscoverInput,
  DiscoverResult,
  EntryIR,
  ExportPackageInput,
  ExportPackageResult,
  HarnessService,
  ImportPackageInput,
  ImportPackageResult,
  InspectPackageResult,
  JsonObject,
  Operation,
  OperationState,
  PlanInput,
  PluginInfo,
  ReadInput,
  ResumeInput,
  ResumePlan,
  SessionDocument,
  SessionInfo,
  SessionIR,
  SessionRef,
  TransferPlan,
  TransferStep,
  VerificationResult,
} from "./types.js";

const MOCK_PLUGINS: PluginInfo[] = [
  {
    id: "mock",
    name: "Mock Harness",
    version: "0.1.0",
    apiVersion: "1.0",
    irVersions: ["1.0"],
    capabilities: [
      "discover",
      "read",
      "write",
      "verify",
      "resume.native",
      "resume.handoff",
      "tool.calls",
      "tool.results",
      "atomic_write",
      "source_fingerprint",
    ],
    permissions: ["session.discover", "session.read", "session.write", "fs.read", "fs.write"],
    roles: ["source", "target", "launch", "oracle"],
    health: "healthy",
    description: "Built-in deterministic adapter for CLI and MCP development",
  },
  {
    id: "mock.source",
    name: "Mock Source",
    version: "0.1.0",
    apiVersion: "1.0",
    irVersions: ["1.0"],
    capabilities: ["discover", "read", "source_fingerprint"],
    permissions: ["session.discover", "session.read", "fs.read"],
    roles: ["source"],
    health: "healthy",
    description: "Read-only side of the built-in mock adapter",
  },
  {
    id: "mock.target",
    name: "Mock Target",
    version: "0.1.0",
    apiVersion: "1.0",
    irVersions: ["1.0"],
    capabilities: ["write", "verify", "resume.native", "resume.handoff", "atomic_write"],
    permissions: ["session.write", "fs.write"],
    roles: ["target", "launch", "oracle"],
    health: "healthy",
    description: "Write-only side of the built-in mock adapter",
  },
];

const MOCK_SESSIONS: SessionInfo[] = [
  {
    id: "mock-session-1",
    nativeId: "mock-session-1",
    title: "Mock migration session",
    cwd: process.cwd(),
    projectId: "mock-project",
    updatedAt: "2026-11-29T00:00:00.000Z",
    sourceInstanceId: "mock-instance",
    metadata: { messageCount: 2, mock: true },
  },
  {
    id: "mock-session-2",
    nativeId: "mock-session-2",
    title: "Mock tool-call session",
    cwd: process.cwd(),
    projectId: "mock-project",
    updatedAt: "2026-11-28T00:00:00.000Z",
    sourceInstanceId: "mock-instance",
    metadata: { messageCount: 3, mock: true },
  },
];

interface StoredPlan {
  plan: TransferPlan;
  ir: SessionDocument;
}

interface MockState {
  schemaVersion: 1;
  plans: Record<string, StoredPlan>;
  operations: Record<string, { operation: Operation; ir?: SessionDocument }>;
}

interface MockOptions {
  stateDir?: string;
  now?: () => Date;
  idFactory?: () => string;
}

function emptyState(): MockState {
  return { schemaVersion: 1, plans: {}, operations: {} };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      if (input[key] !== undefined) output[key] = canonicalize(input[key]);
    }
    return output;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function planHashFor(plan: Omit<TransferPlan, "planHash"> & { planHash?: string }): string {
  const { planHash: _planHash, ...rest } = plan;
  return sha256(canonicalJson(rest));
}

function assertIr(value: unknown): asserts value is SessionDocument {
  if (!value || typeof value !== "object") {
    throw new HcpError("INVALID_NATIVE_FORMAT", "IR must be a JSON object");
  }
  const ir = value as Partial<SessionDocument>;
  if (typeof ir.irVersion !== "string" || !ir.session || typeof ir.session !== "object") {
    throw new HcpError("INVALID_NATIVE_FORMAT", "IR requires irVersion and session");
  }
  if (!Array.isArray(ir.entries) || !Array.isArray(ir.assets) || !Array.isArray(ir.degradations)) {
    throw new HcpError("INVALID_NATIVE_FORMAT", "IR requires entries, assets and degradations arrays");
  }
  const ids = new Set<string>();
  let expectedSeq = 0;
  for (const entry of ir.entries as EntryIR[]) {
    if (typeof entry.id !== "string" || ids.has(entry.id)) {
      throw new HcpError("INVALID_NATIVE_FORMAT", "IR entry ids must be unique strings");
    }
    ids.add(entry.id);
    if (entry.seq !== expectedSeq) {
      throw new HcpError("INVALID_NATIVE_FORMAT", `IR entry seq must be continuous; expected ${expectedSeq}`);
    }
    expectedSeq += 1;
    if (!Array.isArray(entry.blocks)) {
      throw new HcpError("INVALID_NATIVE_FORMAT", `IR entry ${entry.id} requires blocks`);
    }
  }
}

function assertPlan(value: unknown): asserts value is TransferPlan {
  if (!value || typeof value !== "object") {
    throw new HcpError("INVALID_ARGUMENT", "Plan must be a JSON object");
  }
  const plan = value as Partial<TransferPlan>;
  if (
    typeof plan.id !== "string" ||
    typeof plan.planHash !== "string" ||
    !plan.source ||
    typeof plan.source.pluginId !== "string" ||
    !plan.target ||
    typeof plan.target.pluginId !== "string" ||
    !Array.isArray(plan.steps) ||
    !Array.isArray(plan.losses)
  ) {
    throw new HcpError("INVALID_ARGUMENT", "Plan is missing required HCP-1 fields");
  }
  const actual = planHashFor(plan as Omit<TransferPlan, "planHash"> & { planHash?: string });
  if (actual !== plan.planHash) {
    throw new HcpError("PLAN_HASH_MISMATCH", "Plan hash does not match plan contents", {
      details: { expected: plan.planHash, actual },
    });
  }
}

function requireCapability(plugin: PluginInfo, capability: string): void {
  if (!plugin.capabilities.includes(capability)) {
    throw new HcpError("CAPABILITY_UNAVAILABLE", `Plugin ${plugin.id} does not declare ${capability}`, {
      details: { pluginId: plugin.id, capability },
    });
  }
}

function mockIr(plugin: PluginInfo, sessionId: string): SessionDocument {
  const session = MOCK_SESSIONS.find((item) => item.nativeId === sessionId);
  if (!session) {
    throw new HcpError("SESSION_NOT_FOUND", `Mock session ${sessionId} was not found`, {
      details: { pluginId: plugin.id, sessionId },
    });
  }
  const fingerprint = sha256(`${plugin.id}:${session.nativeId}:mock-v1`);
  const createdAt = "2026-11-28T00:00:00.000Z";
  const source: SessionIR = {
    id: session.id,
    source: {
      sourceInstanceId: session.sourceInstanceId ?? "mock-instance",
      pluginId: plugin.id,
      pluginVersion: plugin.version,
      harnessId: "mock",
      nativeId: session.nativeId,
      locator: { kind: "mock", sessionId: session.nativeId },
      sourceRevision: {
        algorithm: "sha256",
        value: fingerprint,
        strategy: "content",
        computedAt: createdAt,
      },
      fingerprint: { algorithm: "sha256", value: fingerprint },
    },
    title: session.title,
    createdAt,
    updatedAt: session.updatedAt,
    cwd: session.cwd
      ? {
          namespace: process.platform === "win32" ? "windows" : "posix",
          absolutePath: session.cwd,
          original: session.cwd,
        }
      : undefined,
    metadata: { ...session.metadata, mock: true },
  };
  const entries: EntryIR[] = [
    {
      id: `${session.id}-entry-0`,
      seq: 0,
      role: "user",
      blocks: [{ type: "text", text: "Help me migrate this conversation." }],
      createdAt,
      source: { nativeType: "mock.user" },
    },
    {
      id: `${session.id}-entry-1`,
      seq: 1,
      role: "assistant",
      blocks: [
        { type: "text", text: "The mock adapter preserves this message and its metadata." },
        {
          type: "tool_call",
          id: `${session.id}-call-1`,
          name: "mock.echo",
          arguments: { value: "hello" },
        },
      ],
      createdAt,
      model: "mock-model",
      source: { nativeType: "mock.assistant" },
    },
    {
      id: `${session.id}-entry-2`,
      seq: 2,
      role: "assistant",
      blocks: [
        {
          type: "tool_result",
          toolCallId: `${session.id}-call-1`,
          content: [{ type: "text", text: "hello" }],
          isError: false,
        },
      ],
      createdAt,
      source: { nativeType: "mock.tool_result" },
    },
  ];
  const assets: AssetIR[] = [];
  const degradations: DegradationIR[] = [];
  return {
    irVersion: "1.0",
    session: source,
    entries,
    assets,
    degradations,
    extensions: { mock: { sessionId: session.nativeId } },
  };
}

function extractMockIr(plan: TransferPlan): SessionDocument | undefined {
  const extensions = plan.extensions;
  if (!extensions || typeof extensions !== "object") return undefined;
  const mock = (extensions as Record<string, unknown>).mock;
  if (!mock || typeof mock !== "object") return undefined;
  const ir = (mock as Record<string, unknown>).ir;
  return ir && typeof ir === "object" ? (ir as SessionDocument) : undefined;
}

function handoffMarkdown(ir: SessionDocument): string {
  const lines = [`# ${ir.session.title ?? ir.session.id}`, ""];
  for (const entry of ir.entries) {
    lines.push(`## ${entry.role} (${entry.seq})`, "");
    for (const block of entry.blocks) {
      if (block.type === "text" && typeof block.text === "string") lines.push(block.text, "");
      else if (block.type === "tool_call") lines.push("```json", JSON.stringify(block, null, 2), "```", "");
      else if (block.type === "tool_result") lines.push("```json", JSON.stringify(block, null, 2), "```", "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function createMockService(options: MockOptions = {}): HarnessService {
  const stateDir = options.stateDir ?? process.env.HCP_STATE_DIR ?? path.join(tmpdir(), "harnessbridge-cli-state");
  const stateFile = path.join(stateDir, "state.json");
  const now = options.now ?? (() => new Date());
  const idFactory = options.idFactory ?? (() => randomUUID());

  async function loadState(): Promise<MockState> {
    try {
      const text = await readFile(stateFile, "utf8");
      const parsed = JSON.parse(text) as MockState;
      if (parsed.schemaVersion !== 1 || !parsed.plans || !parsed.operations) return emptyState();
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw new HcpError("INTERNAL_ERROR", `Failed to read mock state: ${(error as Error).message}`, { cause: error });
    }
  }

  async function saveState(state: MockState): Promise<void> {
    await mkdir(stateDir, { recursive: true });
    const tempFile = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tempFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tempFile, stateFile);
  }

  function plugin(id: string): PluginInfo {
    const found = MOCK_PLUGINS.find((item) => item.id === id);
    if (!found) {
      throw new HcpError("PLUGIN_NOT_FOUND", `Plugin ${id} was not found`, { details: { pluginId: id } });
    }
    return found;
  }

  function event(type: string, message: string, data?: Record<string, unknown>) {
    return { at: now().toISOString(), type, message, ...(data ? { data } : {}) };
  }

  function updateOperation(state: MockState, operation: Operation): Operation {
    operation.updatedAt = now().toISOString();
    state.operations[operation.id] = { ...state.operations[operation.id], operation };
    return operation;
  }

  return {
    async listPlugins() {
      return MOCK_PLUGINS.map((item) => ({ ...item }));
    },

    async discover(input: DiscoverInput): Promise<DiscoverResult> {
      const selected = plugin(input.plugin);
      requireCapability(selected, "discover");
      return {
        plugin: selected,
        sessions: MOCK_SESSIONS.map((session) => ({
          ...session,
          cwd: input.cwd ?? session.cwd,
          metadata: { ...session.metadata, cwdFilter: input.cwd ?? null },
        })),
        warnings: [],
      };
    },

    async read(input: ReadInput): Promise<SessionDocument> {
      const selected = plugin(input.plugin);
      requireCapability(selected, "read");
      return mockIr(selected, input.session);
    },

    async plan(input: PlanInput): Promise<TransferPlan> {
      const sourcePlugin = plugin(input.source);
      const targetPlugin = plugin(input.target);
      requireCapability(sourcePlugin, "read");
      requireCapability(targetPlugin, "write");
      assertIr(input.input);
      const timestamp = now().toISOString();
      const sourceRevision = input.input.session.source.fingerprint?.value ?? sha256(canonicalJson(input.input));
      const mode = input.mode ?? "native";
      const stableTransferKey = sha256(
        canonicalJson({
          sourceInstanceId: input.input.session.source.sourceInstanceId,
          sourceAccountId: input.input.session.source.accountId ?? null,
          sourceHarnessId: input.input.session.source.harnessId,
          sourceNativeId: input.input.session.source.nativeId,
          targetInstanceId: "mock-target-instance",
          targetAccountId: null,
          targetProjectId: input.input.session.metadata?.projectId ?? "ungrouped",
          mode,
          transformVersion: "mock-v1",
        }),
      );
      const base: Omit<TransferPlan, "planHash"> = {
        id: `plan_${idFactory()}`,
        mode,
        source: {
          pluginId: sourcePlugin.id,
          nativeId: input.input.session.source.nativeId,
          instanceId: input.input.session.source.sourceInstanceId,
          title: input.input.session.title,
        },
        target: {
          pluginId: targetPlugin.id,
          nativeId: `mock-target-${input.input.session.source.nativeId}`,
          instanceId: "mock-target-instance",
          projectId: typeof input.input.session.metadata?.projectId === "string" ? input.input.session.metadata.projectId : undefined,
          title: input.input.session.title,
        },
        steps: [
          { id: "snapshot", kind: "snapshot", title: "Snapshot source IR" },
          { id: "backup", kind: "backup", title: "Create target backup", destructive: false },
          { id: "write", kind: "write", title: "Write target session", destructive: true },
          { id: "verify", kind: "verify", title: "Read back and verify target" },
          { id: "resume", kind: "resume", title: "Build resume plan" },
        ],
        losses: [
          {
            path: "$.session.metadata",
            field: "mock",
            status: "preserved",
            reason: "Mock adapter preserves metadata",
          },
        ],
        requiredCapabilities: ["read", "write", "verify", "atomic_write", "source_fingerprint"],
        conflictPolicy: input.conflictPolicy ?? "skip",
        backupPolicy: input.backupPolicy ?? "always",
        stableTransferKey,
        attempt: 1,
        dryRun: Boolean(input.dryRun),
        extensions: {
          mock: {
            ir: input.input,
            sourceRevision,
            targetBaseline: sha256(`target:${input.input.session.source.nativeId}`),
            policy: { conflictPolicy: input.conflictPolicy ?? "skip", backupPolicy: input.backupPolicy ?? "always" },
            createdAt: timestamp,
          },
        },
      };
      const plan: TransferPlan = { ...base, planHash: planHashFor(base) };
      const state = await loadState();
      state.plans[plan.id] = { plan, ir: input.input };
      await saveState(state);
      return plan;
    },

    async apply(input: { plan: TransferPlan; dryRun?: boolean }): Promise<Operation> {
      assertPlan(input.plan);
      const state = await loadState();
      const stored = state.plans[input.plan.id];
      const ir = stored?.ir ?? extractMockIr(input.plan);
      if (!ir) {
        throw new HcpError("INVALID_ARGUMENT", "Plan has no mock IR payload", {
          details: { planId: input.plan.id },
        });
      }
      assertIr(ir);
      const timestamp = now().toISOString();
      const dryRun = Boolean(input.dryRun);
      const operation: Operation = {
        id: `op_${idFactory()}`,
        planId: input.plan.id,
        planHash: input.plan.planHash,
        state: dryRun ? "DRY_RUN" : "COMPLETED",
        progress: 100,
        mode: input.plan.mode,
        source: input.plan.source,
        target: input.plan.target,
        createdAt: timestamp,
        updatedAt: timestamp,
        dryRun,
        events: [
          event("operation.created", "Operation created", { planId: input.plan.id }),
          event("plan.validated", "Plan hash validated"),
        ],
        result: dryRun
          ? { message: "Dry run completed without native writes" }
          : {
              targetSessionId: input.plan.target.nativeId,
              entriesWritten: ir.entries.length,
              assetsWritten: ir.assets.length,
              message: "Mock target write completed",
            },
      };
      if (!dryRun) {
        operation.events.push(event("write.committed", "Mock target write committed"));
        operation.events.push(event("verify.completed", "Mock verification completed"));
      }
      state.operations[operation.id] = { operation, ir };
      await saveState(state);
      return operation;
    },

    async status(operationId: string): Promise<Operation> {
      const state = await loadState();
      const stored = state.operations[operationId];
      if (!stored) {
        throw new HcpError("OPERATION_NOT_FOUND", `Operation ${operationId} was not found`, {
          details: { operationId },
        });
      }
      return stored.operation;
    },

    async verify(operationId: string): Promise<VerificationResult> {
      const state = await loadState();
      const stored = state.operations[operationId];
      if (!stored) {
        throw new HcpError("OPERATION_NOT_FOUND", `Operation ${operationId} was not found`, {
          details: { operationId },
        });
      }
      const operation = stored.operation;
      const ir = stored.ir;
      const terminal = !["ROLLED_BACK", "CANCELLED", "FAILED"].includes(operation.state);
      const checks = [
        {
          name: "operation_state",
          ok: terminal,
          message: terminal ? `Operation is ${operation.state}` : `Operation is ${operation.state}`,
        },
        {
          name: "entry_count",
          ok: terminal && Boolean(ir) && operation.result?.entriesWritten === ir?.entries.length,
          message: terminal ? "Entry count matches" : "Target is not available for verification",
        },
        {
          name: "asset_hashes",
          ok: terminal && Boolean(ir) && (ir?.assets.length ?? 0) === Number(operation.result?.assetsWritten ?? -1),
          message: terminal ? "Asset hashes match" : "Target assets are not available for verification",
        },
      ];
      return {
        operationId,
        ok: checks.every((check) => check.ok),
        checkedAt: now().toISOString(),
        checks,
      };
    },

    async rollback(operationId: string): Promise<Operation> {
      const state = await loadState();
      const stored = state.operations[operationId];
      if (!stored) {
        throw new HcpError("OPERATION_NOT_FOUND", `Operation ${operationId} was not found`, {
          details: { operationId },
        });
      }
      if (stored.operation.state === "ROLLED_BACK") return stored.operation;
      stored.operation.state = "ROLLED_BACK";
      stored.operation.progress = 100;
      stored.operation.events.push(event("rollback.completed", "Mock rollback completed"));
      stored.operation.result = { ...stored.operation.result, rolledBack: true };
      updateOperation(state, stored.operation);
      await saveState(state);
      return stored.operation;
    },

    async resume(input: ResumeInput): Promise<ResumePlan> {
      const state = await loadState();
      const stored = state.operations[input.operationId];
      if (!stored) {
        throw new HcpError("OPERATION_NOT_FOUND", `Operation ${input.operationId} was not found`, {
          details: { operationId: input.operationId },
        });
      }
      const mode = input.mode ?? "native";
      const dryRun = Boolean(input.dryRun);
      if (mode === "handoff") {
        const markdown = stored.ir ? handoffMarkdown(stored.ir) : "# Handoff\n";
        const result: ResumePlan = {
          operationId: input.operationId,
          mode,
          dryRun,
          launched: false,
          simulated: true,
          prompt: markdown,
          reason: dryRun ? "Dry run; launcher was not invoked" : "Mock launcher does not spawn processes",
        };
        stored.operation.state = "RESUMABLE";
        stored.operation.events.push(event("resume.planned", "Handoff resume plan created", { mode }));
        await saveState(state);
        return result;
      }
      const result: ResumePlan = {
        operationId: input.operationId,
        mode,
        dryRun,
        launched: false,
        simulated: true,
        command: ["mock-harness", "resume", stored.operation.target.nativeId],
        cwd: process.cwd(),
        reason: dryRun ? "Dry run; launcher was not invoked" : "Mock launcher does not spawn processes",
      };
      stored.operation.state = "RESUMABLE";
      stored.operation.events.push(event("resume.planned", "Native resume plan created", { mode }));
      await saveState(state);
      return result;
    },

    async cancel(operationId: string): Promise<Operation> {
      const state = await loadState();
      const stored = state.operations[operationId];
      if (!stored) {
        throw new HcpError("OPERATION_NOT_FOUND", `Operation ${operationId} was not found`, {
          details: { operationId },
        });
      }
      if (stored.operation.state === "CANCELLED") return stored.operation;
      stored.operation.state = "CANCELLED";
      stored.operation.events.push(event("operation.cancelled", "Mock operation cancelled"));
      updateOperation(state, stored.operation);
      await saveState(state);
      return stored.operation;
    },
  };
}

type CoreModule = typeof import("@harnessbridge/core");
type CoreAdapter = NonNullable<NonNullable<Parameters<CoreModule["createHarnessBridge"]>[0]>["adapters"]>[number];
type CoreTransferPlan = Awaited<ReturnType<HarnessBridge["planTransfer"]>>;
type CoreOperationRecord = Awaited<ReturnType<HarnessBridge["getStatus"]>>;
type CoreVerificationReport = Awaited<ReturnType<HarnessBridge["verify"]>>;
type CoreResumePlan = Awaited<ReturnType<HarnessBridge["resume"]>>;
type CoreWritePlan = Awaited<ReturnType<CoreAdapter["planWrite"]>>;
type CoreManifest = ReturnType<HarnessBridge["registry"]["list"]>[number];
type CoreDetection = Awaited<ReturnType<HarnessBridge["discover"]>>[number]["detection"];
type CoreIR = NonNullable<Parameters<HarnessBridge["planTransfer"]>[0]["ir"]>;

export interface CoreServiceOptions {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

const CORE_ADAPTER_PACKAGES = [
  "@harnessbridge/adapter-claude-code",
  "@harnessbridge/adapter-codex",
  "@harnessbridge/adapter-dsh",
  "@harnessbridge/adapter-antigravity",
  "@harnessbridge/adapter-alma",
] as const;

function localizedText(value: Record<string, string> | undefined, fallback: string): string {
  if (!value) return fallback;
  return value.en ?? value["zh-CN"] ?? Object.values(value)[0] ?? fallback;
}

function rolesForManifest(manifest: CoreManifest): string[] {
  const roles: string[] = [];
  if (manifest.capabilities.includes("read")) roles.push("source");
  if (manifest.capabilities.includes("write")) roles.push("target");
  if (manifest.capabilities.includes("resume.native") || manifest.capabilities.includes("resume.handoff")) roles.push("launch");
  if (manifest.capabilities.includes("verify")) roles.push("oracle");
  return roles;
}

async function toPluginInfo(
  bridge: HarnessBridge,
  manifest: CoreManifest,
  knownDetection?: CoreDetection,
): Promise<PluginInfo> {
  let health: PluginInfo["health"] = "healthy";
  try {
    const detection = knownDetection ?? await bridge.registry.detect(manifest.id);
    health = detection.healthy ? "healthy" : detection.installed ? "degraded" : "unavailable";
  } catch {
    health = "unavailable";
  }
  return {
    id: manifest.id,
    name: localizedText(manifest.name, manifest.id),
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    irVersions: [...manifest.irVersions],
    capabilities: [...manifest.capabilities],
    permissions: [...manifest.permissions],
    roles: rolesForManifest(manifest),
    health,
    description: localizedText(manifest.description, manifest.id),
    manifest: manifest as unknown as JsonObject,
  };
}

function writePlanFile(stateDir: string, planId: string): string {
  return path.join(stateDir, "core-write-plans", `${sha256(planId)}.json`);
}

async function persistWritePlan(stateDir: string, plan: CoreWritePlan): Promise<void> {
  const directory = path.join(stateDir, "core-write-plans");
  await mkdir(directory, { recursive: true });
  const file = writePlanFile(stateDir, plan.id);
  const tempFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempFile, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  await rename(tempFile, file);
}

async function loadWritePlan(stateDir: string, planId: string): Promise<CoreWritePlan | undefined> {
  try {
    const text = await readFile(writePlanFile(stateDir, planId), "utf8");
    return JSON.parse(text) as CoreWritePlan;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function wrapCoreAdapter(
  adapter: CoreAdapter,
  stateDir: string,
  writePlans: Map<string, CoreWritePlan>,
  PluginError: CoreModule["PluginError"],
  DomainCode: CoreModule["DomainCode"],
): CoreAdapter {
  const capabilities = [...adapter.manifest.capabilities];
  if (
    (adapter.manifest.handoff.markdown || adapter.manifest.handoff.prompt)
    && !capabilities.includes("resume.handoff")
  ) {
    capabilities.push("resume.handoff");
  }
  return {
    ...adapter,
    manifest: {
      ...adapter.manifest,
      capabilities,
    },
    async readSession(ctx, ref) {
      try {
        return await adapter.readSession(ctx, ref);
      } catch (error) {
        if (error && typeof error === "object" && (error as { code?: unknown }).code === "SOURCE_NOT_FOUND") {
          throw new PluginError(DomainCode.SOURCE_NOT_FOUND, error instanceof Error ? error.message : String(error), {
            cause: error,
          });
        }
        throw error;
      }
    },
    async planWrite(ctx, input) {
      const plan = await adapter.planWrite(ctx, input);
      writePlans.set(plan.id, plan);
      await persistWritePlan(stateDir, plan);
      return plan;
    },
    async beginWrite(ctx, plan, options) {
      const completePlan = writePlans.get(plan.id) ?? await loadWritePlan(stateDir, plan.id);
      return adapter.beginWrite(ctx, completePlan ?? plan, options);
    },
  };
}

function adapterFromModule(value: unknown, packageName: string): CoreAdapter {
  const module = value as { adapter?: unknown; default?: unknown };
  const adapter = module.adapter ?? module.default;
  if (!adapter || typeof adapter !== "object") {
    throw new HcpError("INTERNAL_ERROR", `${packageName} does not export an adapter`, {
      details: { packageName },
    });
  }
  const candidate = adapter as Partial<CoreAdapter>;
  if (!candidate.manifest || typeof candidate.planWrite !== "function" || typeof candidate.beginWrite !== "function") {
    throw new HcpError("INTERNAL_ERROR", `${packageName} exports an invalid adapter`, {
      details: { packageName },
    });
  }
  return adapter as CoreAdapter;
}

function transferStep(action: string): Pick<TransferStep, "kind" | "title" | "destructive"> {
  const normalized = action.toLowerCase();
  if (normalized.includes("snapshot")) return { kind: "snapshot", title: "Snapshot source IR", destructive: false };
  if (normalized.includes("backup")) return { kind: "backup", title: "Create target backup", destructive: false };
  if (normalized.includes("write")) return { kind: "write", title: "Write target session", destructive: true };
  if (normalized.includes("verify")) return { kind: "verify", title: "Read back and verify target", destructive: false };
  if (normalized.includes("resume")) return { kind: "resume", title: "Build resume plan", destructive: false };
  return { kind: "transform", title: action, destructive: false };
}

function toCliTransferPlan(plan: CoreTransferPlan, dryRun = false): TransferPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) => ({ ...step, ...transferStep(step.action) })),
    dryRun,
  } as unknown as TransferPlan;
}

function normalizeOperationState(state: CoreOperationRecord["state"]): OperationState {
  switch (state) {
    case "ARCHIVED":
      return "COMPLETED";
    case "SOURCE_MISSING":
    case "TOMBSTONED":
      return "FAILED";
    case "COMMIT_UNKNOWN":
      return "COMMIT_UNKNOWN";
    default:
      return state;
  }
}

function toJsonObject(value: unknown): JsonObject | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  return { value };
}

function toCliOperation(record: CoreOperationRecord): Operation {
  const target = record.target ?? record.plan.target;
  return {
    id: record.operationId,
    planId: record.plan.id,
    planHash: record.plan.planHash,
    state: normalizeOperationState(record.state),
    progress: Math.max(0, Math.min(100, Math.round(record.progress * 100))),
    mode: record.plan.mode,
    source: record.plan.source as unknown as SessionRef,
    target: {
      ...target,
      nativeId: target.nativeId ?? record.plan.source.nativeId ?? "",
    } as Operation["target"],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    dryRun: record.state === "DRY_RUN",
    events: [],
    result: toJsonObject(record.result),
    error: record.error ? toJsonObject(record.error) : undefined,
  };
}

function toCliVerification(operationId: string, report: CoreVerificationReport): VerificationResult {
  return {
    operationId,
    ok: report.ok,
    checkedAt: report.verifiedAt,
    checks: report.checks.map((check) => {
      const details: JsonObject = {};
      if (Object.prototype.hasOwnProperty.call(check, "expected")) details.expected = check.expected;
      if (Object.prototype.hasOwnProperty.call(check, "actual")) details.actual = check.actual;
      return {
        name: check.name,
        ok: check.ok,
        message: check.message ?? (check.ok ? "Passed" : "Failed"),
        ...(Object.keys(details).length > 0 ? { details } : {}),
      };
    }),
  };
}

function toCliResumePlan(operationId: string, plan: CoreResumePlan): ResumePlan {
  return {
    operationId,
    mode: plan.mode,
    dryRun: Boolean(plan.dryRun),
    launched: false,
    simulated: false,
    command: plan.command ? [plan.command.executableId, ...plan.command.argv] : undefined,
    cwd: plan.command?.cwd?.absolutePath,
    prompt: plan.handoff?.content,
    handoffFile: plan.handoff?.path?.absolutePath,
    reason: "Core adapter produced a resume plan; the CLI does not spawn processes",
  };
}

export async function createCoreService(options: CoreServiceOptions = {}): Promise<HarnessService> {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? env.HCP_STATE_DIR ?? path.join(tmpdir(), "harnessbridge-cli-core-state");
  const databasePath = env.HCP_CORE_DB || path.join(stateDir, "core.sqlite");
  const writePlans = new Map<string, CoreWritePlan>();

  try {
    await mkdir(stateDir, { recursive: true });
    const modules = await Promise.all<unknown>([
      import("@harnessbridge/core"),
      ...CORE_ADAPTER_PACKAGES.map((packageName) => import(packageName)),
    ]);
    const core = modules[0] as CoreModule;
    if (typeof core.createHarnessBridge !== "function") {
      throw new HcpError("INTERNAL_ERROR", "@harnessbridge/core does not export createHarnessBridge");
    }
    const adapters = modules.slice(1).map((module, index) => {
      const packageName = CORE_ADAPTER_PACKAGES[index];
      return wrapCoreAdapter(
        adapterFromModule(module, packageName),
        stateDir,
        writePlans,
        core.PluginError,
        core.DomainCode,
      );
    });
    const bridge = core.createHarnessBridgeAsync
      ? await core.createHarnessBridgeAsync({
          databasePath,
          adapters,
          assetClient: new FileAssetClient(path.join(stateDir, "assets")),
          settings: {
            backupRoot: path.join(stateDir, "backups"),
            jobConcurrency: 1,
          },
        })
      : core.createHarnessBridge({
          databasePath,
          adapters,
          assetClient: new FileAssetClient(path.join(stateDir, "assets")),
          settings: {
            backupRoot: path.join(stateDir, "backups"),
            jobConcurrency: 1,
          },
        });

    return {
      async exportPackage(input: ExportPackageInput): Promise<ExportPackageResult> {
        const manifest = await bridge.exportPackage({
          refs: [{ pluginId: input.plugin, nativeId: input.session }],
          outputPath: input.output,
          includeAssets: input.includeAssets,
        });
        return {
          output: path.resolve(input.output),
          packageId: manifest.packageId,
          sessions: manifest.sessions.length,
          files: manifest.files.length,
        };
      },

      async inspectPackage(packagePath: string): Promise<InspectPackageResult> {
        const result = await bridge.inspectPackage(packagePath);
        return {
          manifest: result.manifest as unknown as JsonObject,
          sessions: result.sessions.map((session) => ({
            key: session.key,
            title: session.ir.session.title,
            entries: session.ir.entries.length,
            assets: session.ir.assets.length,
          })),
        };
      },

      async importPackage(input: ImportPackageInput): Promise<ImportPackageResult> {
        const result = await bridge.importPackage({
          packagePath: input.packagePath,
          targetPluginId: input.target,
          targetPath: input.targetPath,
          pathMappings: input.pathMappings,
          conflictPolicy: input.conflictPolicy,
          backupPolicy: input.backupPolicy,
          dryRun: input.dryRun,
          wait: true,
        });
        return {
          packageId: result.packageId,
          sessions: result.sessions,
          operations: result.operations.map(toCliOperation),
        };
      },

      async listPlugins() {
        const manifests = bridge.registry.list();
        return Promise.all(manifests.map((manifest) => toPluginInfo(bridge, manifest)));
      },

      async discover(input: DiscoverInput): Promise<DiscoverResult> {
        const results = await bridge.discover(
          input.plugin,
          input.cwd ? { filters: { cwd: input.cwd } } : undefined,
        );
        const result = results[0];
        if (!result) {
          throw new HcpError("PLUGIN_NOT_FOUND", `Plugin ${input.plugin} was not found`, {
            details: { pluginId: input.plugin },
          });
        }
        const manifest = bridge.registry.getManifest(input.plugin);
        return {
          plugin: await toPluginInfo(bridge, manifest, result.detection),
          sessions: result.sessions.sessions.map((session) => ({
            id: session.id,
            nativeId: session.nativeId,
            title: session.title,
            cwd: typeof session.metadata?.cwd === "string" ? session.metadata.cwd : undefined,
            projectId: session.projectRef?.stableProjectKey,
            updatedAt: session.updatedAt,
            sourceInstanceId: result.pluginId,
            metadata: {
              ...(session.metadata ?? {}),
              ...(session.messageCount === undefined ? {} : { messageCount: session.messageCount }),
              ...(session.model ? { model: session.model } : {}),
              ...(session.projectRef ? { projectRef: session.projectRef } : {}),
              ...(session.path ? { path: session.path } : {}),
            },
          })),
          warnings: result.detection.limitations ?? [],
        };
      },

      async read(input: ReadInput): Promise<SessionDocument> {
        const ir = await bridge.readSession({
          pluginId: input.plugin,
          nativeId: input.session,
          metadata: {
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.assetsDir ? { assetsDir: input.assetsDir } : {}),
          },
        });
        return structuredClone(ir) as unknown as SessionDocument;
      },

      async plan(input: PlanInput): Promise<TransferPlan> {
        const ir = input.input as unknown as CoreIR;
        const source = ir.session.source;
        const sourceFile = typeof source.locator.filePath === "string" ? source.locator.filePath : undefined;
        const sourcePath = sourceFile
          ? {
              namespace: source.sourceRoot?.namespace ?? "unknown",
              absolutePath: sourceFile,
              original: sourceFile,
              normalized: sourceFile,
              resolution: "native" as const,
            }
          : source.sourceRoot;
        const projectId = ir.session.projectRef?.projectId
          ?? ir.session.projectRef?.stableProjectKey
          ?? (typeof ir.session.metadata?.projectId === "string" ? ir.session.metadata.projectId : undefined);
        const plan = await bridge.planTransfer({
          source: {
            pluginId: input.source,
            instanceId: source.sourceInstanceId,
            accountId: source.accountId,
            nativeId: source.nativeId,
            ...(sourcePath ? { path: sourcePath } : {}),
            metadata: { locator: source.locator },
          },
          target: {
            pluginId: input.target,
            ...(projectId ? { projectId } : {}),
          },
          targetProjectId: projectId,
          ir,
          mode: input.mode,
          conflictPolicy: input.conflictPolicy,
          backupPolicy: input.backupPolicy,
          dryRun: input.dryRun,
        });
        const storedWritePlan = writePlans.get(plan.id) ?? await loadWritePlan(stateDir, plan.id);
        const writePlan = storedWritePlan
          ? {
              ...storedWritePlan,
              extensions: {
                ...storedWritePlan.extensions,
                planHash: plan.planHash,
              },
            }
          : undefined;
        if (writePlan) {
          writePlans.set(plan.id, writePlan);
          await persistWritePlan(stateDir, writePlan);
        }
        const completePlan = writePlan
          ? { ...plan, source: writePlan.source, target: writePlan.target }
          : plan;
        return toCliTransferPlan(completePlan, Boolean(input.dryRun));
      },

      async apply(input: { plan: TransferPlan; dryRun?: boolean }): Promise<Operation> {
        let record = await bridge.applyTransfer(input.plan as unknown as CoreTransferPlan, {
          wait: false,
          dryRun: Boolean(input.dryRun),
        });
        if (record.jobId) record = await bridge.waitForOperation(record.operationId);
        if (record.error) {
          throw new HcpError(record.error.code ?? "INTERNAL_ERROR", record.error.message, {
            details: record.error.details,
            retryable: false,
            cause: record.error,
          });
        }
        return toCliOperation(record);
      },

      async status(operationId: string): Promise<Operation> {
        return toCliOperation(await bridge.getStatus(operationId));
      },

      async verify(operationId: string): Promise<VerificationResult> {
        return toCliVerification(operationId, await bridge.verify(operationId));
      },

      async rollback(operationId: string): Promise<Operation> {
        return toCliOperation(await bridge.rollback(operationId));
      },

      async resume(input: ResumeInput): Promise<ResumePlan> {
        const plan = await bridge.resume(input.operationId, {
          mode: input.mode,
          dryRun: input.dryRun,
        });
        return toCliResumePlan(input.operationId, plan);
      },

      async cancel(operationId: string): Promise<Operation> {
        return toCliOperation(await bridge.cancel(operationId));
      },

      async resolve(operationId: string): Promise<Operation> {
        return toCliOperation(await bridge.resolveCommitUnknown(operationId));
      },
    };
  } catch (error) {
    if (error instanceof HcpError) throw error;
    throw new HcpError("INTERNAL_ERROR", `Failed to initialize @harnessbridge/core: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export interface LoadServiceOptions {
  adapter?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

export async function loadService(options: LoadServiceOptions = {}): Promise<HarnessService> {
  const env = options.env ?? process.env;
  const adapter = options.adapter ?? env.HCP_ADAPTER;
  if (adapter === "mock") return createMockService({ stateDir: options.stateDir });
  if (adapter === "core" || env.HCP_USE_CORE === "1") {
    return createCoreService({ stateDir: options.stateDir, env });
  }
  return createMockService({ stateDir: options.stateDir });
}

export const terminalOperationStates = new Set<OperationState>([
  "COMPLETED",
  "ALREADY_CURRENT",
  "FAILED",
  "CANCELLED",
  "ROLLED_BACK",
]);

export type { ApplyInput };
