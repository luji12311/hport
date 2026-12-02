import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMockService } from "../src/core.js";

describe("mock HarnessService", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(tmpdir(), "hcp-core-test-"));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("runs the complete migration lifecycle", async () => {
    const service = createMockService({ stateDir });
    const plugins = await service.listPlugins();
    expect(plugins.map((plugin) => plugin.id)).toEqual(["mock", "mock.source", "mock.target"]);

    const discovered = await service.discover({ plugin: "mock" });
    expect(discovered.sessions).toHaveLength(2);

    const ir = await service.read({ plugin: "mock", session: "mock-session-1" });
    expect(ir.entries.map((entry) => entry.seq)).toEqual([0, 1, 2]);

    const plan = await service.plan({
      source: "mock",
      target: "mock.target",
      input: ir,
      dryRun: true,
    });
    expect(plan.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.stableTransferKey).toMatch(/^[a-f0-9]{64}$/);

    const operation = await service.apply({ plan, dryRun: false });
    expect(operation.state).toBe("COMPLETED");
    expect(operation.dryRun).toBe(false);

    const verification = await service.verify(operation.id);
    expect(verification.ok).toBe(true);
    expect(verification.checks.every((check) => check.ok)).toBe(true);

    const resume = await service.resume({ operationId: operation.id, mode: "native", dryRun: true });
    expect(resume.command).toEqual(["mock-harness", "resume", "mock-target-mock-session-1"]);
    expect(resume.launched).toBe(false);

    const rolledBack = await service.rollback(operation.id);
    expect(rolledBack.state).toBe("ROLLED_BACK");
    expect((await service.status(operation.id)).state).toBe("ROLLED_BACK");
  });

  it("persists cancellation and rejects tampered plans", async () => {
    const service = createMockService({ stateDir });
    const ir = await service.read({ plugin: "mock", session: "mock-session-1" });
    const plan = await service.plan({ source: "mock", target: "mock.target", input: ir });
    const operation = await service.apply({ plan });
    const cancelled = await service.cancel(operation.id);
    expect(cancelled.state).toBe("CANCELLED");
    expect((await service.status(operation.id)).state).toBe("CANCELLED");

    const tampered = { ...plan, mode: "handoff" as const };
    await expect(service.apply({ plan: tampered })).rejects.toMatchObject({
      domainCode: "PLAN_HASH_MISMATCH",
    });
  });
});
