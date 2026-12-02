import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createMockService } from "../src/core.js";

function capture() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => {
    out += chunk.toString();
  });
  stderr.on("data", (chunk) => {
    err += chunk.toString();
  });
  return {
    stdout,
    stderr,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

describe("CLI commands", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(tmpdir(), "hcp-cli-unit-"));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("emits plugin JSON and discover NDJSON", async () => {
    const service = createMockService({ stateDir });
    const pluginsIo = capture();
    expect(await runCli(["plugins", "list", "--json"], { service, ...pluginsIo })).toBe(0);
    expect(JSON.parse(pluginsIo.out)).toHaveLength(3);

    const discoverIo = capture();
    expect(await runCli(["discover", "--plugin", "mock", "--ndjson"], { service, ...discoverIo })).toBe(0);
    const events = discoverIo.out.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(events.map((event) => event.type)).toEqual([
      "plugin.discovered",
      "session.discovered",
      "session.discovered",
    ]);
  });

  it("plans from stdin, requires confirmation, and applies with --yes", async () => {
    const service = createMockService({ stateDir });
    const ir = await service.read({ plugin: "mock", session: "mock-session-1" });

    const planInput = new PassThrough();
    planInput.end(JSON.stringify(ir));
    const planIo = capture();
    expect(
      await runCli(
        ["plan", "--source", "mock", "--target", "mock.target", "--input", "-", "--dry-run", "--json"],
        { service, stdin: planInput, ...planIo },
      ),
    ).toBe(0);
    const plan = JSON.parse(planIo.out);

    const dryRunInput = new PassThrough();
    dryRunInput.end(JSON.stringify(plan));
    const dryRunIo = capture();
    expect(
      await runCli(["apply", "--plan", "-", "--dry-run", "--json"], {
        service,
        stdin: dryRunInput,
        ...dryRunIo,
      }),
    ).toBe(0);
    expect(JSON.parse(dryRunIo.out).state).toBe("DRY_RUN");

    const deniedInput = new PassThrough();
    deniedInput.end(JSON.stringify(plan));
    const deniedIo = capture();
    expect(
      await runCli(["apply", "--plan", "-", "--non-interactive", "--json"], {
        service,
        stdin: deniedInput,
        ...deniedIo,
      }),
    ).toBe(2);
    expect(JSON.parse(deniedIo.out).error.domainCode).toBe("CONFIRMATION_REQUIRED");

    const applyInput = new PassThrough();
    applyInput.end(JSON.stringify(plan));
    const applyIo = capture();
    expect(
      await runCli(["apply", "--plan", "-", "--yes", "--json"], {
        service,
        stdin: applyInput,
        ...applyIo,
      }),
    ).toBe(0);
    const operation = JSON.parse(applyIo.out);
    expect(operation.state).toBe("COMPLETED");
    expect(operation.dryRun).toBe(false);

    const verifyIo = capture();
    expect(await runCli(["verify", operation.id, "--json"], { service, ...verifyIo })).toBe(0);
    expect(JSON.parse(verifyIo.out).ok).toBe(true);

    const rollbackIo = capture();
    expect(await runCli(["rollback", operation.id, "--yes", "--json"], { service, ...rollbackIo })).toBe(0);
    expect(JSON.parse(rollbackIo.out).state).toBe("ROLLED_BACK");
  });

  it("prints completion scripts and completion candidates", async () => {
    const service = createMockService({ stateDir });
    const scriptIo = capture();
    expect(await runCli(["completion", "powershell"], { service, ...scriptIo })).toBe(0);
    expect(scriptIo.out).toContain("Register-ArgumentCompleter");

    const completeIo = capture();
    expect(await runCli(["__complete", "discover", "--"], { service, ...completeIo })).toBe(0);
    expect(completeIo.out).toContain("--plugin");
    expect(completeIo.out).toContain("--ndjson");
  });
});
