import { COMMANDS } from "./args.js";
import { HcpError } from "./errors.js";

export type CompletionShell = "bash" | "zsh" | "fish" | "powershell";

const SHELLS: CompletionShell[] = ["bash", "zsh", "fish", "powershell"];

const COMMAND_OPTIONS: Record<string, string[]> = {
  plugins: ["list", "--json", "--help"],
  discover: ["--plugin", "--cwd", "--json", "--ndjson", "--help"],
  read: ["--plugin", "--session", "--cwd", "--out", "--assets-dir", "--json", "--help"],
  plan: ["--source", "--target", "--input", "--dry-run", "--output", "--json", "--help"],
  apply: ["--plan", "--yes", "--non-interactive", "--dry-run", "--json", "--help"],
  status: ["--watch", "--json", "--ndjson", "--interval", "--help"],
  verify: ["--json", "--help"],
  rollback: ["--yes", "--non-interactive", "--json", "--help"],
  resume: ["--mode", "--dry-run", "--json", "--help"],
  cancel: ["--json", "--help"],
  mcp: ["--stdio", "--help"],
  completion: ["bash", "zsh", "fish", "powershell"],
  __complete: [],
};

const VALUE_CANDIDATES: Record<string, string[]> = {
  "--plugin": ["mock", "mock.source", "mock.target"],
  "--source": ["mock", "mock.source"],
  "--target": ["mock", "mock.target"],
  "--mode": ["native", "handoff"],
  "--adapter": ["mock", "core"],
  "--input": ["-"],
  "--plan": ["-"],
  "--out": ["-"],
  "--output": ["-"],
};

export function isCompletionShell(value: string): value is CompletionShell {
  return (SHELLS as string[]).includes(value);
}

export function completionScript(shell: CompletionShell): string {
  switch (shell) {
    case "bash":
      return [
        "_hcp_complete() {",
        '  local cur="${COMP_WORDS[COMP_CWORD]}"',
        '  local -a prior=("${COMP_WORDS[@]:1:COMP_CWORD-1}")',
        '  local candidates',
        '  candidates="$(hcp __complete "${prior[@]}" 2>/dev/null)"',
        '  COMPREPLY=( $(compgen -W "$candidates" -- "$cur") )',
        "}",
        "complete -F _hcp_complete hcp",
        "",
      ].join("\n");
    case "zsh":
      return [
        "#compdef hcp",
        "_hcp() {",
        "  local -a candidates",
        '  candidates=("${(@f)$(hcp __complete ${words[2,-2]} 2>/dev/null)}")',
        "  _describe 'hcp' candidates",
        "}",
        "compdef _hcp hcp",
        "",
      ].join("\n");
    case "fish":
      return [
        "function __hcp_complete",
        "  set -l tokens (commandline -opc)",
        "  hcp __complete $tokens[2..-1] 2>/dev/null",
        "end",
        "complete -c hcp -f -a '(__hcp_complete)'",
        "",
      ].join("\n");
    case "powershell":
      return [
        "Register-ArgumentCompleter -Native -CommandName hcp -ScriptBlock {",
        "  param($wordToComplete, $commandAst, $cursorPosition)",
        "  $tokens = $commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() }",
        "  & hcp __complete @tokens 2>$null | Where-Object { $_ -like \"$wordToComplete*\" } | ForEach-Object {",
        "    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
        "  }",
        "}",
        "",
      ].join("\n");
  }
}

export function completeTokens(tokens: string[]): string[] {
  if (tokens.length === 0) return [...COMMANDS];
  const command = tokens[0];
  if (command === "completion") return SHELLS;
  if (command === "plugins") return tokens.length === 1 ? ["list"] : [];
  if (command === "__complete") return [];

  const previous = tokens[tokens.length - 2];
  if (previous && VALUE_CANDIDATES[previous]) return VALUE_CANDIDATES[previous];

  const current = tokens[tokens.length - 1] ?? "";
  const options = COMMAND_OPTIONS[command] ?? [];
  if (current.startsWith("-")) return options.filter((item) => item.startsWith(current));
  if (current === "") return options;
  return options.filter((item) => item.startsWith(current));
}

export function requireCompletionShell(value: string | undefined): CompletionShell {
  if (!value || !isCompletionShell(value)) {
    throw new HcpError("INVALID_ARGUMENT", "completion requires one of: bash, zsh, fish, powershell");
  }
  return value;
}
