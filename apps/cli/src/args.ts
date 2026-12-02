import { HcpError } from "./errors.js";

export interface ParsedArgs {
  command: string;
  subcommand?: string;
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
}

const VALUE_OPTIONS = new Set([
  "--plugin",
  "--cwd",
  "--session",
  "--out",
  "--assets-dir",
  "--source",
  "--target",
  "--input",
  "--plan",
  "--package",
  "--target-path",
  "--map",
  "--mode",
  "--output",
  "--state-dir",
  "--adapter",
  "--interval",
]);

const BOOLEAN_OPTIONS = new Set([
  "--json",
  "--ndjson",
  "--dry-run",
  "--non-interactive",
  "--yes",
  "--watch",
  "--include-assets",
  "--stdio",
  "--help",
  "--version",
  "--no-color",
]);

export const COMMANDS = [
  "plugins",
  "discover",
  "read",
  "plan",
  "apply",
  "status",
  "verify",
  "rollback",
  "resume",
  "cancel",
  "resolve",
  "export",
  "inspect",
  "import",
  "mcp",
  "completion",
  "__complete",
] as const;

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean | string[]> = {};
  let literal = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (literal) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      literal = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);

    if (name === "--help" || name === "-h") {
      options["--help"] = true;
      continue;
    }
    if (name === "--version" || name === "-v") {
      options["--version"] = true;
      continue;
    }
    if (VALUE_OPTIONS.has(name)) {
      const value = inlineValue ?? argv[++index];
      if (value === undefined || (value.startsWith("--") && inlineValue === undefined)) {
        throw new HcpError("INVALID_ARGUMENT", `${name} requires a value`);
      }
      options[name] = value;
      continue;
    }
    if (BOOLEAN_OPTIONS.has(name)) {
      if (inlineValue !== undefined) {
        if (inlineValue !== "true" && inlineValue !== "false") {
          throw new HcpError("INVALID_ARGUMENT", `${name} expects true or false`);
        }
        options[name] = inlineValue === "true";
      } else {
        options[name] = true;
      }
      continue;
    }
    throw new HcpError("INVALID_ARGUMENT", `Unknown option: ${name}`);
  }

  const [command, second, ...rest] = positionals;
  if (!command) {
    throw new HcpError("INVALID_ARGUMENT", "A command is required; run hcp --help");
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    throw new HcpError("INVALID_ARGUMENT", `Unknown command: ${command}`);
  }
  if (options["--json"] && options["--ndjson"]) {
    throw new HcpError("INVALID_ARGUMENT", "--json and --ndjson are mutually exclusive");
  }
  const hasSubcommand = command === "plugins" || command === "completion";
  return {
    command,
    subcommand: hasSubcommand ? second : undefined,
    positionals: hasSubcommand ? rest : positionals.slice(1),
    options,
  };
}

export function optionString(
  options: ParsedArgs["options"],
  name: string,
): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

export function optionBoolean(
  options: ParsedArgs["options"],
  name: string,
): boolean {
  return options[name] === true;
}

export function requireSubcommand(parsed: ParsedArgs, expected: string): void {
  if (parsed.subcommand !== expected) {
    throw new HcpError("INVALID_ARGUMENT", `Expected subcommand: ${expected}`);
  }
}
