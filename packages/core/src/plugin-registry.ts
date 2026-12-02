import {
  IRSchema,
  ManifestSchema,
  sha256,
  type Capability,
  type Degradation,
  type DiscoveryResult,
  type HarnessDetection,
  type IR,
  type Manifest,
  type Permission,
  type PlanWriteInput,
  type ReadSessionResult,
  type ResumePlan,
  type SessionPage,
  type SessionQuery,
  type SessionRef,
  type SourceFingerprint,
  type VerificationReport,
  type WriteOperation,
  type WritePlan,
  type WriteResult,
} from "@harnessbridge/protocol";
import { DomainCode, PermissionAssetClient, PluginError, type BeginWriteOptions, type CommitWriteOptions, type HarnessAdapter, type PluginContext } from "@harnessbridge/plugin-sdk";
import { AssetGateway } from "./asset-gateway.js";
import { assertSourceFingerprintUnchanged, resolveSourceFingerprint, sourceFingerprintForTarget, type ResolvedSourceFingerprint, type SourceFingerprintExpectation } from "./source-fingerprint.js";

const SourceFingerprintExtension = "__harnessbridge_source_fingerprint";
const TargetSourceRevisionExtension = "sourceRevisionHash";

const PermissionForCapability: Record<string, string> = {
  discover: "session.discover",
  read: "session.read",
  write: "session.write",
  verify: "session.read",
  "resume.native": "session.read",
  "resume.handoff": "session.read",
};

interface WriteContext {
  pluginId: string;
  plan: WritePlan;
  fingerprint: ResolvedSourceFingerprint;
}

export class PluginRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();
  private readonly permissionAssetClients = new Map<string, PermissionAssetClient>();
  private readonly permissions = new Map<string, Set<string>>();
  private readonly writeContexts = new Map<string, WriteContext>();

  constructor(readonly assetGateway: AssetGateway = new AssetGateway()) {}

  register(adapter: HarnessAdapter): Manifest {
    const manifest = ManifestSchema.parse(adapter.manifest);
    if (this.adapters.has(manifest.id)) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `plugin ${manifest.id} is already registered`);
    this.adapters.set(manifest.id, adapter);
    this.permissions.set(manifest.id, new Set(manifest.permissions));
    return manifest;
  }

  unregister(id: string): boolean {
    this.permissions.delete(id);
    return this.adapters.delete(id);
  }

  list(): Manifest[] {
    return [...this.adapters.values()].map((adapter) => structuredClone(adapter.manifest)).sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, `plugin ${id} is not registered`);
    return adapter;
  }

  getManifest(id: string): Manifest {
    return structuredClone(this.get(id).manifest);
  }

  setPermissions(id: string, permissions: readonly string[]): void {
    const manifest = this.getManifest(id);
    this.permissions.set(id, new Set(permissions.filter((permission) => manifest.permissions.includes(permission as never))));
  }

  grantedPermissions(id: string): string[] {
    this.get(id);
    return [...(this.permissions.get(id) ?? [])];
  }

  effectiveCapabilities(id: string): Capability[] {
    const manifest = this.getManifest(id);
    const granted = new Set(this.grantedPermissions(id));
    return manifest.capabilities.filter((capability) => {
      const required = PermissionForCapability[capability];
      return !required || granted.has(required);
    });
  }

  assertCapability(id: string, capability: Capability): void {
    if (!this.effectiveCapabilities(id).includes(capability)) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, `plugin ${id} lacks effective capability ${capability}`);
    }
  }

  async withContext<T>(id: string, callback: (context: PluginContext) => Promise<T>): Promise<T> {
    const adapter = this.get(id);
    const controller = new AbortController();
    const permissions = this.grantedPermissions(id);
    let assetClient = this.permissionAssetClients.get(id);
    if (!assetClient) {
      assetClient = new PermissionAssetClient(this.assetGateway.client, new Set(permissions as Permission[]));
      this.permissionAssetClients.set(id, assetClient);
    }
    const context: PluginContext = {
      manifest: adapter.manifest,
      assetClient,
      signal: controller.signal,
      permissions,
      effectiveCapabilities: this.effectiveCapabilities(id),
      reportProgress: () => {},
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    };
    return callback(context);
  }

  detect(id: string): Promise<HarnessDetection> {
    this.assertCapability(id, "discover");
    return this.withContext(id, (context) => this.get(id).detect(context));
  }

  async discover(id: string, query?: SessionQuery): Promise<DiscoveryResult> {
    this.assertCapability(id, "discover");
    return this.withContext(id, async (context) => {
      const adapter = this.get(id);
      const detection = await adapter.detect(context);
      const sessions = await adapter.listSessions(context, query);
      return { pluginId: id, detection, sessions, capabilities: this.effectiveCapabilities(id), permissions: this.grantedPermissions(id) };
    });
  }

  listSessions(id: string, query?: SessionQuery): Promise<SessionPage> {
    this.assertCapability(id, "discover");
    return this.withContext(id, (context) => this.get(id).listSessions(context, query));
  }

  readSession(id: string, ref: SessionRef): Promise<ReadSessionResult> {
    this.assertCapability(id, "read");
    return this.withContext(id, (context) => this.get(id).readSession(context, ref));
  }

  async planWrite(id: string, input: PlanWriteInput): Promise<WritePlan> {
    this.assertCapability(id, "write");
    const ir = IRSchema.parse(input.ir);
    assertNoErrorDegradations(ir.degradations);
    const fingerprint = await resolveSourceFingerprint(ir, input.sourceFingerprint?.value ?? input.sourceRevisionHash);
    const canonical: SourceFingerprint = { strategy: fingerprint.strategy, value: fingerprint.value };
    const targetRevisionHash = sourceFingerprintForTarget(fingerprint, id);
    const plan = await this.withContext(id, (context) => this.get(id).planWrite(context, {
      ...input,
      ir,
      sourceRevisionHash: targetRevisionHash,
      sourceFingerprint: canonical,
    }));
    assertNoErrorDegradations(plan.degradations ?? []);
    return {
      ...plan,
      sourceFingerprint: canonical,
      extensions: {
        ...(plan.extensions ?? {}),
        [SourceFingerprintExtension]: canonical,
        [TargetSourceRevisionExtension]: targetRevisionHash,
      },
    };
  }

  async beginWrite(id: string, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    this.assertCapability(id, "write");
    const prepared = await this.prepareWrite(id, plan);
    const operation = await this.withContext(id, (context) => this.get(id).beginWrite(context, prepared.plan, options));
    const context: WriteContext = { pluginId: id, plan: prepared.plan, fingerprint: prepared.fingerprint };
    this.writeContexts.set(operation.operationId, context);
    this.writeContexts.set(operation.journalToken, context);
    return operation;
  }

  async commitWrite(id: string, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    this.assertCapability(id, "write");
    const tracked = this.writeContexts.get(operation.operationId) ?? this.writeContexts.get(operation.journalToken);
    if (tracked && tracked.pluginId === id) await this.prepareWrite(id, tracked.plan);
    return this.withContext(id, (context) => this.get(id).commitWrite(context, operation, options));
  }

  private async prepareWrite(id: string, plan: WritePlan): Promise<{ plan: WritePlan; fingerprint: ResolvedSourceFingerprint }> {
    assertNoErrorDegradations(plan.degradations ?? []);
    const storedIr = plan.extensions?.ir ? IRSchema.parse(plan.extensions.ir) : undefined;
    if (storedIr) assertNoErrorDegradations(storedIr.degradations);

    const expected = readExpectedFingerprint(plan);
    const snapshot = plan.extensions?.sourceMode === "snapshot" && storedIr;
    const sourceIr = snapshot
      ? storedIr
      : mergeDegradations(IRSchema.parse((await this.readSession(plan.source.pluginId, plan.source)).ir), []);
    assertNoErrorDegradations(sourceIr.degradations);
    const fingerprint = snapshot
      ? {
          strategy: expected?.strategy ?? sourceIr.session.source.fingerprint?.strategy ?? sourceIr.session.source.sourceRevision?.strategy ?? "content" as const,
          value: expected?.value ?? sourceIr.session.source.fingerprint?.value ?? sourceIr.session.source.sourceRevision?.value ?? sha256(JSON.stringify(sourceIr)),
          fileByteHash: undefined,
        }
      : await assertSourceFingerprintUnchanged(sourceIr, expected);
    const canonical: SourceFingerprint = { strategy: fingerprint.strategy, value: fingerprint.value };
    const targetRevisionHash = sourceFingerprintForTarget(fingerprint, id);

    return {
      fingerprint,
      plan: {
        ...plan,
        sourceFingerprint: canonical,
        extensions: {
          ...(plan.extensions ?? {}),
          [SourceFingerprintExtension]: canonical,
          [TargetSourceRevisionExtension]: targetRevisionHash,
        },
      },
    };
  }

  verifySession(id: string, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    this.assertCapability(id, "verify");
    return this.withContext(id, (context) => this.get(id).verifySession(context, ref, expected));
  }

  resumePlan(id: string, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const capability = options?.mode === "handoff" ? "resume.handoff" : "resume.native";
    this.assertCapability(id, capability);
    return this.withContext(id, (context) => this.get(id).resumePlan(context, ref, options));
  }

  async rollbackWrite(id: string, operation: WriteOperation): Promise<{ ok: boolean; operationId: string }> {
    const adapter = this.get(id);
    if (!adapter.rollbackWrite) throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, `plugin ${id} does not implement rollbackWrite`);
    return this.withContext(id, (context) => adapter.rollbackWrite!(context, operation));
  }

  async operationStatus(id: string, operationId: string) {
    const adapter = this.get(id);
    if (!adapter.operationStatus) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, `plugin ${id} does not implement operationStatus`);
    return this.withContext(id, (context) => adapter.operationStatus!(context, operationId));
  }

  async cancelOperation(id: string, operationId: string) {
    const adapter = this.get(id);
    if (!adapter.cancelOperation) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, `plugin ${id} does not implement cancelOperation`);
    return this.withContext(id, (context) => adapter.cancelOperation!(context, operationId));
  }
}

function readExpectedFingerprint(plan: WritePlan): SourceFingerprintExpectation | undefined {
  if (plan.sourceFingerprint) return plan.sourceFingerprint;
  const value = plan.extensions?.[SourceFingerprintExtension];
  if (value && typeof value === "object") {
    const candidate = value as Partial<SourceFingerprint>;
    if ((candidate.strategy === "file-byte" || candidate.strategy === "sqlite-content-snapshot" || candidate.strategy === "transcript-chunk-set") && typeof candidate.value === "string") {
      return { strategy: candidate.strategy, value: candidate.value };
    }
  }
  const legacyValue = plan.extensions?.[TargetSourceRevisionExtension];
  return typeof legacyValue === "string" ? { value: legacyValue } : undefined;
}

function mergeDegradations(ir: IR, degradations: readonly Degradation[]): IR {
  if (degradations.length === 0) return ir;
  const merged = [...ir.degradations];
  const seen = new Set(merged.map((item) => `${item.id}\u0000${item.path}\u0000${item.message}`));
  for (const degradation of degradations) {
    const key = `${degradation.id}\u0000${degradation.path}\u0000${degradation.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(degradation);
    }
  }
  return { ...ir, degradations: merged };
}

function assertNoErrorDegradations(degradations: readonly Degradation[]): void {
  const blocking = degradations.filter((degradation) => degradation.severity === "error" || degradation.strategy === "error");
  if (blocking.length > 0) {
    throw new PluginError(DomainCode.INVALID_IR, "source contains error degradations and cannot be written", {
      degradations: blocking,
      details: { count: blocking.length, paths: blocking.map((item) => item.path) },
    });
  }
}
