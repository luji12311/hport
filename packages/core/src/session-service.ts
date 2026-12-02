import { IRSchema, type Degradation, type DiscoveryResult, type IR, type SessionPage, type SessionQuery, type SessionRef, type SessionSummary } from "@harnessbridge/protocol";
import { PluginError, DomainCode } from "@harnessbridge/plugin-sdk";
import type { PluginRegistry } from "./plugin-registry.js";
import { resolveSourceFingerprint } from "./source-fingerprint.js";

export class SessionService {
  constructor(
    private readonly registry: PluginRegistry,
    private readonly cache = new Map<string, IR>(),
  ) {}

  async discover(pluginId?: string, query?: SessionQuery): Promise<DiscoveryResult[]> {
    const ids = pluginId ? [pluginId] : this.registry.list().map((manifest) => manifest.id);
    return Promise.all(ids.map((id) => this.registry.discover(id, query)));
  }

  async listSessions(pluginId?: string, query?: SessionQuery): Promise<SessionSummary[]> {
    const ids = pluginId ? [pluginId] : this.registry.list().map((manifest) => manifest.id);
    const pages = await Promise.all(ids.map((id) => this.registry.listSessions(id, query)));
    return pages.flatMap((page) => page.sessions).sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
  }

  async readSession(ref: SessionRef): Promise<IR> {
    const key = `${ref.pluginId}:${ref.instanceId ?? "default"}:${ref.accountId ?? "default"}:${ref.nativeId ?? ref.path?.absolutePath ?? ""}`;
    const cached = this.cache.get(key);
    if (cached) return structuredClone(cached);
    const result = await this.registry.readSession(ref.pluginId, ref);
    const parsed = IRSchema.parse(result.ir);
    const ir = mergeDegradations(parsed, result.degradations ?? []);
    const fingerprint = await resolveSourceFingerprint(ir);
    if (ir.session.source.fingerprint) ir.session.source.fingerprint.strategy = fingerprint.strategy;
    if (ir.session.source.sourceRevision) ir.session.source.sourceRevision.strategy = fingerprint.strategy;
    this.cache.set(key, structuredClone(ir));
    return ir;
  }

  async search(query: string, pluginId?: string): Promise<SessionSummary[]> {
    const sessions = await this.listSessions(pluginId, { search: query, limit: 100 });
    return sessions.filter((session) => `${session.title ?? ""} ${session.nativeId}`.toLowerCase().includes(query.toLowerCase()));
  }

  invalidate(ref: SessionRef): void {
    const key = `${ref.pluginId}:${ref.instanceId ?? "default"}:${ref.accountId ?? "default"}:${ref.nativeId ?? ref.path?.absolutePath ?? ""}`;
    this.cache.delete(key);
  }

  clearCache(): void {
    this.cache.clear();
  }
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
