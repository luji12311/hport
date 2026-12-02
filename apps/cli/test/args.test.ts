import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { EXIT_CODES, exitCodeForDomain } from "../src/errors.js";

describe("CLI argument parsing", () => {
  it("keeps operation ids as positionals", () => {
    const parsed = parseArgs(["status", "op_123", "--json"]);
    expect(parsed.command).toBe("status");
    expect(parsed.subcommand).toBeUndefined();
    expect(parsed.positionals).toEqual(["op_123"]);
  });

  it("keeps subcommands only for plugins and completion", () => {
    expect(parseArgs(["plugins", "list", "--json"])).toMatchObject({
      command: "plugins",
      subcommand: "list",
      positionals: [],
    });
    expect(parseArgs(["completion", "powershell"])).toMatchObject({
      command: "completion",
      subcommand: "powershell",
      positionals: [],
    });
  });

  it("supports stdin and equals-style values", () => {
    const parsed = parseArgs(["plan", "--source=mock", "--target", "mock.target", "--input", "-"]);
    expect(parsed.options).toMatchObject({
      "--source": "mock",
      "--target": "mock.target",
      "--input": "-",
    });
  });

  it("parses portable package export and import options", () => {
    expect(parseArgs([
      "export",
      "--plugin", "codex",
      "--session", "session-1",
      "--out", "session.hcp",
      "--include-assets",
      "--json",
    ])).toMatchObject({
      command: "export",
      positionals: [],
      options: {
        "--plugin": "codex",
        "--session": "session-1",
        "--out": "session.hcp",
        "--include-assets": true,
        "--json": true,
      },
    });
    expect(parseArgs([
      "import",
      "session.hcp",
      "--target", "claude-code",
      "--target-path", "D:/restored",
      "--map", "C:/old=D:/restored",
      "--yes",
    ])).toMatchObject({
      command: "import",
      positionals: ["session.hcp"],
      options: {
        "--target": "claude-code",
        "--target-path": "D:/restored",
        "--map": "C:/old=D:/restored",
        "--yes": true,
      },
    });
  });

  it("rejects unknown options and conflicting output modes", () => {
    expect(() => parseArgs(["discover", "--wat"])).toThrow(/Unknown option/);
    expect(() => parseArgs(["discover", "--json", "--ndjson"])).toThrow(/mutually exclusive/);
  });
});

describe("HCP-1 exit codes", () => {
  it("maps domain codes to the protocol table", () => {
    expect(exitCodeForDomain("CONFIRMATION_REQUIRED")).toBe(EXIT_CODES.INVALID_ARGUMENT);
    expect(exitCodeForDomain("PERMISSION_DENIED")).toBe(EXIT_CODES.PERMISSION_DENIED);
    expect(exitCodeForDomain("VERSION_INCOMPATIBLE")).toBe(EXIT_CODES.VERSION_INCOMPATIBLE);
    expect(exitCodeForDomain("SOURCE_CHANGED")).toBe(EXIT_CODES.SOURCE_CHANGED);
    expect(exitCodeForDomain("VERIFICATION_FAILED")).toBe(EXIT_CODES.VERIFICATION_FAILED);
    expect(exitCodeForDomain("TARGET_WRITE_CONFLICT")).toBe(EXIT_CODES.TARGET_WRITE_CONFLICT);
    expect(exitCodeForDomain("OPERATION_CANCELLED")).toBe(EXIT_CODES.OPERATION_CANCELLED);
    expect(exitCodeForDomain("INTERNAL_ERROR")).toBe(EXIT_CODES.INTERNAL_ERROR);
  });
});
