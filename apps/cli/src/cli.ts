import { parseArgs, optionBoolean, optionString, requireSubcommand, type ParsedArgs } from "./args.js";
import { completionScript, completeTokens, requireCompletionShell } from "./completion.js";
import { loadService, terminalOperationStates } from "./core.js";
import { asHcpError, errorPayload, HcpError } from "./errors.js";
import {
  confirmYesNo,
  readJsonSource,
  writeJson,
  writeNdjson,
  writeText,
  writeTextFile,
} from "./io.js";
import {
  applyPlan,
  cancelOperation,
  createPlan,
  discoverSessions,
  exportPackage,
  getStatus,
  importPackage,
  inspectPackage,
  listPlugins,
  readSession,
  resumeOperation,
  resolveOperation,
  rollbackOperation,
  verifyOperation,
} from "./operations.js";
import type {
  HarnessService,
  JsonObject,
  Operation,
  SessionDocument,
  TransferPlan,
} from "./types.js";

export const CLI_VERSION = "0.1.0";

export interface RunCliOptions {
  service?: HarnessService;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

const HELP = `HPort HCP-1 CLI

Usage:
  hcp plugins list [--json]
  hcp discover --plugin <id> [--cwd <path>] [--json|--ndjson]
  hcp read --plugin <id> --session <native-id> [--out <ir.json>] [--json]
  hcp plan --source <plugin-id> --target <plugin-id> --input <ir.json> [--dry-run] [--json]
  hcp apply --plan <plan.json> [--yes] [--non-interactive] [--dry-run] [--json]
  hcp status <operationId> [--watch] [--json|--ndjson]
  hcp verify <operationId> [--json]
  hcp rollback <operationId> [--yes] [--json]
  hcp resume <operationId> [--mode native|handoff] [--dry-run] [--json]
  hcp cancel <operationId> [--json]
  hcp resolve <operationId> [--json]
  hcp export --plugin <id> --session <native-id> --out <file.hcp> [--include-assets] [--json]
  hcp inspect <file.hcp> [--json]
  hcp import <file.hcp> --target <plugin-id> [--target-path <path>] [--map old=new] [--dry-run] [--yes] [--json]
  hcp mcp --stdio
  hcp completion <bash|zsh|fish|powershell>
  hcp __complete <tokens...>

Global I/O:
  --input -             Read JSON from stdin
  --output -            Write the primary result to stdout
  --json                Emit one JSON object
  --ndjson              Emit one JSON event per line
  --non-interactive     Never prompt; missing confirmation exits 2
  --yes                 Confirm the current apply or rollback
  --dry-run             Perform no native writes

Exit codes:
  0 success, 2 arguments/confirmation, 3 permission, 4 version,
  5 source changed, 6 verification, 7 target conflict, 8 cancelled, 10 internal
`;

function commandHelp(command: string): string {
  const line = HELP.split("\n").find((item) => item.trimStart().startsWith(`hcp ${command}`));
  return line ? `${line.trim()}\n\n${HELP}` : HELP;
}

function humanFormat(command: string, value: unknown): string {
  if (command === "plugins") {
    const plugins = value as Array<{ id: string; name: string; version: string; health: string; capabilities: string[] }>;
    return [
      "PLUGIN              NAME                 VERSION  HEALTH   CAPABILITIES",
      ...plugins.map((plugin) =>
        [
          plugin.id.padEnd(20),
          plugin.name.padEnd(21),
          plugin.version.padEnd(9),
          plugin.health.padEnd(9),
          plugin.capabilities.join(","),
        ].join("  "),
      ),
      "",
    ].join("\n");
  }
  if (command === "discover") {
    const result = value as { plugin: { id: string }; sessions: Array<{ nativeId: string; title?: string; cwd?: string }> };
    return [
      `Plugin: ${result.plugin.id}`,
      ...result.sessions.map((session) => `${session.nativeId}\t${session.title ?? "(untitled)"}\t${session.cwd ?? ""}`),
      "",
    ].join("\n");
  }
  if (command === "read") {
    const ir = value as SessionDocument;
    if ("session" in ir && "entries" in ir) {
      return `Read ${ir.session.source.nativeId}: ${ir.entries.length} entries, ${ir.assets.length} assets, IR ${ir.irVersion}\n`;
    }
    const meta = ir as unknown as { out?: string; session?: string; entries?: number; assets?: number };
    return `Wrote ${meta.out ?? "IR"}: ${meta.entries ?? 0} entries, ${meta.assets ?? 0} assets\n`;
  }
  if (command === "plan") {
    const plan = value as TransferPlan;
    return `Plan ${plan.id}\n  ${plan.source.pluginId}:${plan.source.nativeId} -> ${plan.target.pluginId}:${plan.target.nativeId}\n  mode=${plan.mode} hash=${plan.planHash}\n`;
  }
  if (command === "export") {
    const result = value as { output: string; packageId: string; sessions: number; files: number };
    return `Exported ${result.sessions} session(s), ${result.files} file(s) to ${result.output}\n  packageId=${result.packageId}\n`;
  }
  if (command === "inspect") {
    const result = value as { manifest: { packageId: string }; sessions: Array<{ key: string; title?: string; entries: number; assets: number }> };
    return [
      `Package ${result.manifest.packageId}`,
      ...result.sessions.map((session) => `${session.key}\t${session.title ?? "(untitled)"}\tentries=${session.entries}\tassets=${session.assets}`),
      "",
    ].join("\n");
  }
  if (command === "import") {
    const result = value as { packageId: string; sessions: Array<{ key: string; state?: string; targetNativeId?: string }> };
    return [
      `Imported package ${result.packageId}`,
      ...result.sessions.map((session) => `${session.key}\t${session.state ?? "UNKNOWN"}\t${session.targetNativeId ?? ""}`),
      "",
    ].join("\n");
  }
  if (command === "verify") {
    const result = value as { operationId: string; ok: boolean; checks: Array<{ name: string; ok: boolean }> };
    return [
      `Verification ${result.operationId}: ${result.ok ? "OK" : "FAILED"}`,
      ...result.checks.map((check) => `  ${check.ok ? "ok" : "fail"}  ${check.name}`),
      "",
    ].join("\n");
  }
  if (command === "resume") {
    const result = value as { mode: string; command?: string[]; prompt?: string; dryRun: boolean; reason?: string };
    if (result.command) return `${result.dryRun ? "[dry-run] " : ""}${result.command.join(" ")}\n`;
    return `${result.dryRun ? "[dry-run] " : ""}${result.prompt ?? result.reason ?? "resume planned"}\n`;
  }
  if (command === "status" || command === "apply" || command === "rollback" || command === "cancel") {
    const operation = value as Operation;
    return `Operation ${operation.id}: ${operation.state} (${operation.progress}%)\n`;
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function emitValue(options: {
  command: string;
  value: unknown;
  parsed: ParsedArgs;
  stdout: NodeJS.WritableStream;
  outputFile?: string;
}): Promise<void> {
  const { command, value, parsed, stdout, outputFile } = options;
  const json = optionBoolean(parsed.options, "--json");
  const ndjson = optionBoolean(parsed.options, "--ndjson");
  if (outputFile && outputFile !== "-") {
    const text = ndjson ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
    await writeTextFile(outputFile, text);
    if (json || ndjson) await writeJson(stdout, { output: outputFile });
    else await writeText(stdout, `Wrote ${outputFile}\n`);
    return;
  }
  if (ndjson) await writeNdjson(stdout, value);
  else if (json) await writeJson(stdout, value);
  else await writeText(stdout, humanFormat(command, value));
}

function validateOutputMode(parsed: ParsedArgs, allowNdjson: boolean): void {
  if (optionBoolean(parsed.options, "--ndjson") && !allowNdjson) {
    throw new HcpError("INVALID_ARGUMENT", `${parsed.command} does not support --ndjson`);
  }
}

function onePositional(parsed: ParsedArgs, label: string): string {
  if (parsed.positionals.length !== 1 || !parsed.positionals[0]) {
    throw new HcpError("INVALID_ARGUMENT", `${label} is required`);
  }
  return parsed.positionals[0];
}

function noPositionals(parsed: ParsedArgs): void {
  if (parsed.positionals.length > 0) {
    throw new HcpError("INVALID_ARGUMENT", `Unexpected arguments: ${parsed.positionals.join(" ")}`);
  }
}

function watchInterval(parsed: ParsedArgs): number {
  const raw = optionString(parsed.options, "--interval");
  if (!raw) return 250;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 25) {
    throw new HcpError("INVALID_ARGUMENT", "--interval must be at least 25 milliseconds");
  }
  return value;
}

async function runStatusWatch(options: {
  service: HarnessService;
  operationId: string;
  parsed: ParsedArgs;
  stdout: NodeJS.WritableStream;
}): Promise<void> {
  const { service, operationId, parsed, stdout } = options;
  const ndjson = optionBoolean(parsed.options, "--ndjson");
  const json = optionBoolean(parsed.options, "--json");
  const interval = watchInterval(parsed);
  let previous: string | undefined;
  for (;;) {
    const operation = await getStatus(service, operationId);
    const serialized = JSON.stringify(operation);
    if (serialized !== previous) {
      previous = serialized;
      if (ndjson) await writeNdjson(stdout, { type: "operation.status", operation });
      else if (!json) await writeText(stdout, humanFormat("status", operation));
    }
    if (terminalOperationStates.has(operation.state)) {
      if (json) await writeJson(stdout, operation);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function confirmOrThrow(options: {
  parsed: ParsedArgs;
  stdin: NodeJS.ReadableStream;
  stderr: NodeJS.WritableStream;
  question: string;
}): Promise<boolean> {
  const { parsed, stdin, stderr, question } = options;
  if (optionBoolean(parsed.options, "--yes")) return true;
  if (optionBoolean(parsed.options, "--non-interactive")) return false;
  return confirmYesNo({ stdin, stderr, question });
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const jsonRequested = argv.includes("--json");
  const ndjsonRequested = argv.includes("--ndjson");

  try {
    if (argv[0] === "__complete") {
      const candidates = completeTokens(argv.slice(1));
      if (candidates.length > 0) await writeText(stdout, `${candidates.join("\n")}\n`);
      return 0;
    }
    if (argv.length === 0) {
      await writeText(stderr, HELP);
      return 2;
    }
    if (argv.includes("--version") && argv.every((token) => token === "--version" || token === "-v")) {
      await writeText(stdout, `${CLI_VERSION}\n`);
      return 0;
    }
    if (argv.includes("--help") && argv.every((token) => token === "--help" || token === "-h")) {
      await writeText(stdout, HELP);
      return 0;
    }

    const parsed = parseArgs(argv);
    if (optionBoolean(parsed.options, "--help")) {
      await writeText(stdout, commandHelp(parsed.command));
      return 0;
    }
    if (optionBoolean(parsed.options, "--version")) {
      await writeText(stdout, `${CLI_VERSION}\n`);
      return 0;
    }
    if (parsed.command === "completion") {
      noPositionals(parsed);
      const shell = requireCompletionShell(parsed.subcommand);
      await writeText(stdout, completionScript(shell));
      return 0;
    }
    if (parsed.command === "mcp") {
      noPositionals(parsed);
      if (!optionBoolean(parsed.options, "--stdio")) {
        throw new HcpError("INVALID_ARGUMENT", "mcp requires --stdio");
      }
      const { startMcpServer } = await import("./mcp.js");
      const service = options.service ?? (await loadService({
        adapter: optionString(parsed.options, "--adapter"),
        stateDir: optionString(parsed.options, "--state-dir"),
        env,
      }));
      await startMcpServer({ service, stdin, stdout, stderr });
      return 0;
    }

    const service = options.service ?? (await loadService({
      adapter: optionString(parsed.options, "--adapter"),
      stateDir: optionString(parsed.options, "--state-dir"),
      env,
    }));
    const outputFile = optionString(parsed.options, "--output");

    switch (parsed.command) {
      case "plugins": {
        requireSubcommand(parsed, "list");
        noPositionals(parsed);
        validateOutputMode(parsed, false);
        const value = await listPlugins(service);
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "discover": {
        noPositionals(parsed);
        const value = await discoverSessions(service, {
          plugin: optionString(parsed.options, "--plugin") ?? "",
          cwd: optionString(parsed.options, "--cwd"),
        });
        if (optionBoolean(parsed.options, "--ndjson")) {
          await writeNdjson(stdout, { type: "plugin.discovered", plugin: value.plugin });
          for (const session of value.sessions) {
            await writeNdjson(stdout, { type: "session.discovered", pluginId: value.plugin.id, session });
          }
          for (const warning of value.warnings ?? []) {
            await writeNdjson(stdout, { type: "warning", pluginId: value.plugin.id, message: warning });
          }
        } else {
          await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        }
        return 0;
      }
      case "read": {
        noPositionals(parsed);
        validateOutputMode(parsed, false);
        const value = await readSession(service, {
          plugin: optionString(parsed.options, "--plugin") ?? "",
          session: optionString(parsed.options, "--session") ?? "",
          cwd: optionString(parsed.options, "--cwd"),
          assetsDir: optionString(parsed.options, "--assets-dir"),
        });
        const out = optionString(parsed.options, "--out") ?? outputFile;
        if (out && out !== "-") {
          await writeTextFile(out, `${JSON.stringify(value, null, 2)}\n`);
          const meta = {
            plugin: optionString(parsed.options, "--plugin"),
            session: value.session.source.nativeId,
            out,
            irVersion: value.irVersion,
            entries: value.entries.length,
            assets: value.assets.length,
          };
          if (optionBoolean(parsed.options, "--json")) await writeJson(stdout, meta);
          else await writeText(stdout, humanFormat("read", meta));
        } else {
          await emitValue({ command: parsed.command, value, parsed, stdout });
        }
        return 0;
      }
      case "plan": {
        noPositionals(parsed);
        validateOutputMode(parsed, false);
        const input = await readJsonSource(
          optionString(parsed.options, "--input"),
          stdin,
          "--input",
        ) as SessionDocument;
        const value = await createPlan(service, {
          source: optionString(parsed.options, "--source") ?? "",
          target: optionString(parsed.options, "--target") ?? "",
          input,
          dryRun: optionBoolean(parsed.options, "--dry-run"),
        });
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "apply": {
        noPositionals(parsed);
        validateOutputMode(parsed, false);
        const plan = await readJsonSource(
          optionString(parsed.options, "--plan"),
          stdin,
          "--plan",
        ) as TransferPlan;
        const dryRun = optionBoolean(parsed.options, "--dry-run");
        const yes = dryRun || await confirmOrThrow({
          parsed,
          stdin,
          stderr,
          question: `Apply plan ${plan.id} to ${plan.target.pluginId}?`,
        });
        const value = await applyPlan(service, {
          plan,
          yes,
          nonInteractive: optionBoolean(parsed.options, "--non-interactive"),
          dryRun,
        });
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "status": {
        const operationId = onePositional(parsed, "operationId");
        if (optionBoolean(parsed.options, "--watch")) {
          await runStatusWatch({ service, operationId, parsed, stdout });
        } else {
          const value = await getStatus(service, operationId);
          await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        }
        return 0;
      }
      case "verify": {
        validateOutputMode(parsed, false);
        const value = await verifyOperation(service, onePositional(parsed, "operationId"));
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "rollback": {
        validateOutputMode(parsed, false);
        const operationId = onePositional(parsed, "operationId");
        const yes = await confirmOrThrow({
          parsed,
          stdin,
          stderr,
          question: `Rollback operation ${operationId}?`,
        });
        const value = await rollbackOperation(service, operationId, { yes });
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "resume": {
        validateOutputMode(parsed, false);
        const operationId = onePositional(parsed, "operationId");
        const value = await resumeOperation(service, {
          operationId,
          mode: optionString(parsed.options, "--mode") as "native" | "handoff" | undefined,
          dryRun: optionBoolean(parsed.options, "--dry-run"),
        });
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "cancel": {
        validateOutputMode(parsed, false);
        const value = await cancelOperation(service, onePositional(parsed, "operationId"));
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "resolve": {
        validateOutputMode(parsed, false);
        const value = await resolveOperation(service, onePositional(parsed, "operationId"));
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "export": {
        noPositionals(parsed);
        validateOutputMode(parsed, false);
        const value = await exportPackage(service, {
          plugin: optionString(parsed.options, "--plugin") ?? "",
          session: optionString(parsed.options, "--session") ?? "",
          output: optionString(parsed.options, "--out") ?? outputFile ?? "",
          includeAssets: optionBoolean(parsed.options, "--include-assets") ? true : undefined,
        });
        await emitValue({ command: parsed.command, value, parsed, stdout });
        return 0;
      }
      case "inspect": {
        validateOutputMode(parsed, false);
        const value = await inspectPackage(service, onePositional(parsed, "packagePath"));
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      case "import": {
        validateOutputMode(parsed, false);
        const packagePath = onePositional(parsed, "packagePath");
        const dryRun = optionBoolean(parsed.options, "--dry-run");
        const yes = dryRun || await confirmOrThrow({
          parsed,
          stdin,
          stderr,
          question: `Import ${packagePath} into ${optionString(parsed.options, "--target") ?? "target"}?`,
        });
        const map = optionString(parsed.options, "--map");
        let pathMappings: Array<{ from: string; to: string }> | undefined;
        if (map) {
          const separator = map.indexOf("=");
          if (separator <= 0 || separator === map.length - 1) throw new HcpError("INVALID_ARGUMENT", "--map expects old=new");
          pathMappings = [{ from: map.slice(0, separator), to: map.slice(separator + 1) }];
        }
        const value = await importPackage(service, {
          packagePath,
          target: optionString(parsed.options, "--target") ?? "",
          targetPath: optionString(parsed.options, "--target-path"),
          pathMappings,
          dryRun,
          yes,
        });
        await emitValue({ command: parsed.command, value, parsed, stdout, outputFile });
        return 0;
      }
      default:
        throw new HcpError("INVALID_ARGUMENT", `Unsupported command: ${parsed.command}`);
    }
  } catch (error) {
    const hcpError = asHcpError(error);
    if (jsonRequested || ndjsonRequested) await writeJson(stdout, errorPayload(hcpError) as JsonObject);
    else await writeText(stderr, `error[${hcpError.domainCode}]: ${hcpError.message}\n`);
    return hcpError.exitCode;
  }
}
