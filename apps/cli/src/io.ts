import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { HcpError } from "./errors.js";

export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJsonSource(
  source: string | undefined,
  stdin: NodeJS.ReadableStream,
  label: string,
): Promise<unknown> {
  if (!source) throw new HcpError("INVALID_ARGUMENT", `${label} is required`);
  const text = source === "-" ? await readAll(stdin) : await readFileText(source);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new HcpError("INVALID_ARGUMENT", `${label} must contain valid JSON`, { cause: error });
  }
}

export async function readFileText(filePath: string): Promise<string> {
  try {
    return await import("node:fs/promises").then(({ readFile }) => readFile(filePath, "utf8"));
  } catch (error) {
    throw new HcpError("INVALID_ARGUMENT", `Failed to read ${filePath}: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export async function writeTextFile(filePath: string, text: string): Promise<void> {
  try {
    await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
    await writeFile(filePath, text, "utf8");
  } catch (error) {
    throw new HcpError("INTERNAL_ERROR", `Failed to write ${filePath}: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export function writeText(stream: NodeJS.WritableStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function writeJson(stream: NodeJS.WritableStream, value: unknown): Promise<void> {
  return writeText(stream, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeNdjson(stream: NodeJS.WritableStream, value: unknown): Promise<void> {
  return writeText(stream, `${JSON.stringify(value)}\n`);
}

export async function confirmYesNo(options: {
  stdin: NodeJS.ReadableStream;
  stderr: NodeJS.WritableStream;
  question: string;
}): Promise<boolean> {
  const { stdin, stderr, question } = options;
  if (!(stdin as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY) return false;
  await writeText(stderr, `${question} [y/N] `);
  const rl = createInterface({ input: stdin, output: stderr, terminal: true });
  try {
    for await (const line of rl) {
      const answer = line.trim().toLowerCase();
      return answer === "y" || answer === "yes";
    }
    return false;
  } finally {
    rl.close();
  }
}

export function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}
