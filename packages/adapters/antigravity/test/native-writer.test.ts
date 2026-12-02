import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { IRSchema, type IR } from "@harnessbridge/protocol";
import codexAdapter from "../../codex/src/index.js";
import { buildNativeConversation, installNativeConversation } from "../src/native-writer.js";

interface WireField {
  number: number;
  wireType: number;
  value: number | Buffer;
}

function varint(data: Buffer, offset: number): { value: number; offset: number } {
  let value = 0;
  let scale = 1;
  for (let index = 0; index < 10; index += 1) {
    const byte = data[offset++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return { value, offset };
    scale *= 128;
  }
  throw new Error("invalid varint");
}

function decodeFields(data: Buffer): WireField[] {
  const fields: WireField[] = [];
  let offset = 0;
  while (offset < data.length) {
    const tag = varint(data, offset);
    offset = tag.offset;
    const number = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const item = varint(data, offset);
      offset = item.offset;
      fields.push({ number, wireType, value: item.value });
    } else if (wireType === 2) {
      const length = varint(data, offset);
      offset = length.offset;
      fields.push({ number, wireType, value: data.subarray(offset, offset + length.value) });
      offset += length.value;
    } else if (wireType === 1 || wireType === 5) {
      const length = wireType === 1 ? 8 : 4;
      fields.push({ number, wireType, value: data.subarray(offset, offset + length) });
      offset += length;
    } else {
      throw new Error(`unsupported wire type ${wireType}`);
    }
  }
  return fields;
}

function bytesField(fields: WireField[], number: number): Buffer {
  const values = fields.filter((field) => field.number === number && field.wireType === 2);
  expect(values).toHaveLength(1);
  return values[0].value as Buffer;
}

function varintField(fields: WireField[], number: number): number {
  const values = fields.filter((field) => field.number === number && field.wireType === 0);
  expect(values).toHaveLength(1);
  return Number(values[0].value);
}

function textField(fields: WireField[], number: number): string {
  return bytesField(fields, number).toString("utf8");
}

async function codexFixture(root: string): Promise<{ ir: IR; cwd: string }> {
  const cwd = path.join(root, "workspace");
  const sessions = path.join(root, ".codex", "sessions", "2026", "01", "01");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  const rollout = path.join(sessions, "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");
  const records = [
    { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111", session_id: "11111111-1111-1111-1111-111111111111", timestamp: "2026-01-01T00:00:00.000Z", cwd, cli_version: "fixture" } },
    { timestamp: "2026-01-01T00:00:00.100Z", ordinal: 1, type: "turn_context", payload: { cwd, model: "gpt-fixture" } },
    { timestamp: "2026-01-01T00:00:00.200Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "s1", role: "developer", content: [{ type: "input_text", text: "system fixture" }] } },
    { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 3, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "运行 pwd" }] } },
    { timestamp: "2026-01-01T00:00:01.100Z", ordinal: 4, type: "response_item", payload: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "private thinking" }], encrypted_content: "opaque" } },
    { timestamp: "2026-01-01T00:00:02.000Z", ordinal: 5, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "开始执行" }] } },
    { timestamp: "2026-01-01T00:00:02.100Z", ordinal: 6, type: "response_item", payload: { type: "function_call", id: "fc1", call_id: "call-1", name: "shell", arguments: "{\"command\":\"pwd\"}" } },
    { timestamp: "2026-01-01T00:00:02.200Z", ordinal: 7, type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "C:\\workspace" } },
    { timestamp: "2026-01-01T00:00:03.000Z", ordinal: 8, type: "response_item", payload: { type: "message", id: "a2", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
  ];
  await fs.writeFile(rollout, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  const context = { homeDir: root } as any;
  const read = await codexAdapter.readSession(context, {
    pluginId: codexAdapter.manifest.id,
    nativeId: "11111111-1111-1111-1111-111111111111",
    metadata: { root: path.join(root, ".codex", "sessions") },
  });
  const ir = IRSchema.parse({
    ...read.ir,
    assets: [{
      id: "asset-image-1",
      kind: "image",
      name: "fixture.png",
      mediaType: "image/png",
      size: 1,
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      storage: { mode: "inline", inlineBase64: "YQ==" },
    }],
    entries: read.ir.entries.map((entry, index) => index === 1 ? {
      ...entry,
      blocks: [...entry.blocks, { type: "image", assetId: "asset-image-1", name: "fixture.png" }],
    } : entry),
  });
  return { ir, cwd };
}

describe("Antigravity native SQLite writer", () => {
  it("builds and atomically installs Codex IR with native tool linkage and raw_summary", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-antigravity-native-writer-"));
    try {
      const { ir, cwd } = await codexFixture(root);
      const targetRoot = path.join(root, "target");
      const conversationId = "8524e1a2-9482-42d7-835c-507fba1e42cd";
      const trajectoryId = "0b8fa955-3d06-4b0a-985f-742024080da9";
      const build = buildNativeConversation(ir, {
        conversationId,
        trajectoryId,
        title: "Codex fixture",
        targetPath: cwd,
        projectId: "5997dbfd-9b93-4748-b61c-9bc954cf5931",
        timestamp: "2026-01-01T00:00:03.000Z",
      });
      expect(build.stepCount).toBe(6);
      const degradationText = build.degradations.map((item) => item.message).join("\n");
      expect(degradationText).toContain("reasoning");
      expect(degradationText).toContain("image");
      expect(degradationText).toContain("assets");

      const installed = await installNativeConversation(targetRoot, build, {
        conversationId,
        trajectoryId,
        title: "Codex fixture",
        targetPath: cwd,
        projectId: "5997dbfd-9b93-4748-b61c-9bc954cf5931",
        timestamp: "2026-01-01T00:00:03.000Z",
      });
      expect(installed.conversationPath).toBe(path.join(targetRoot, "conversations", `${conversationId}.db`));

      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const db = new DatabaseSync(installed.conversationPath, { readOnly: true });
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row: any) => row.name);
        expect(tables).toEqual([
          "battle_mode_infos",
          "executor_metadata",
          "gen_metadata",
          "parent_references",
          "steps",
          "trajectory_meta",
          "trajectory_metadata_blob",
        ]);
        expect(db.prepare("SELECT trajectory_type,source FROM trajectory_meta").get()).toMatchObject({ trajectory_type: 4, source: 1 });
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 1 });
        const rows = db.prepare("SELECT idx,step_type,status,metadata,step_payload FROM steps ORDER BY idx").all();
        expect(rows.map((row: any) => [row.step_type, row.status])).toEqual([
          [101, 3],
          [14, 3],
          [15, 3],
          [15, 3],
          [132, 3],
          [15, 3],
        ]);

        const stepExecutionIds = rows.map((row: any) => textField(decodeFields(Buffer.from(row.metadata)), 12));
        const genMetadata = db.prepare("SELECT idx,data,size FROM gen_metadata ORDER BY idx").all();
        const executorMetadata = db.prepare("SELECT idx,data FROM executor_metadata ORDER BY idx").all();
        expect(genMetadata.length).toBeGreaterThan(0);
        expect(executorMetadata).toHaveLength(genMetadata.length);
        const metadataExecutionIds = genMetadata.map((row: any, index: number) => {
          const generation = decodeFields(Buffer.from(row.data));
          const executor = decodeFields(Buffer.from(executorMetadata[index].data));
          const executionId = textField(generation, 4);
          const matchingSteps = rows.filter((step: any) => textField(decodeFields(Buffer.from(step.metadata)), 12) === executionId);
          expect(row.idx).toBe(index);
          expect(row.size).toBe(Buffer.from(row.data).length);
          expect(executorMetadata[index].idx).toBe(index);
          expect(textField(executor, 9)).toBe(executionId);
          expect(matchingSteps.length).toBeGreaterThan(0);
          expect(varintField(executor, 3)).toBe(matchingSteps.at(-1).idx);
          return executionId;
        });
        expect(metadataExecutionIds).toEqual([...new Set(stepExecutionIds)]);

        const systemPayload = decodeFields(bytesField(decodeFields(Buffer.from(rows[0].step_payload)), 114));
        expect(textField(systemPayload, 1)).toBe("system fixture");

        const userPayload = decodeFields(bytesField(decodeFields(Buffer.from(rows[1].step_payload)), 19));
        expect(textField(userPayload, 2)).toBe("运行 pwd");
        expect(textField(decodeFields(bytesField(userPayload, 3)), 1)).toBe("运行 pwd");
        expect(textField(userPayload, 19)).toMatch(/^[0-9a-f-]{36}$/);

        const assistantPayload = decodeFields(bytesField(decodeFields(Buffer.from(rows[2].step_payload)), 20));
        expect(textField(assistantPayload, 1)).toBe("开始执行");
        expect(textField(assistantPayload, 8)).toBe("开始执行");
        expect(textField(assistantPayload, 6)).toMatch(/^bot-/);
        expect(varintField(assistantPayload, 12)).toBe(2);

        const callPayload = decodeFields(bytesField(decodeFields(Buffer.from(rows[3].step_payload)), 20));
        const call = decodeFields(bytesField(callPayload, 7));
        expect(textField(call, 1)).toBe("call-1");
        expect(textField(call, 2)).toBe("shell");
        expect(JSON.parse(textField(call, 3))).toEqual({ command: "pwd" });

        const resultPayload = decodeFields(bytesField(decodeFields(Buffer.from(rows[4].step_payload)), 140));
        const result = decodeFields(bytesField(resultPayload, 2));
        expect(textField(result, 1)).toBe("C:\\workspace");
        const resultMetadata = decodeFields(Buffer.from(rows[4].metadata));
        const linkedCall = decodeFields(bytesField(resultMetadata, 4));
        expect(textField(linkedCall, 1)).toBe("call-1");
        expect(textField(linkedCall, 2)).toBe("shell");
      } finally {
        db.close();
      }

      const summaries = new DatabaseSync(installed.summaryPath, { readOnly: true });
      try {
        const summary = summaries.prepare("SELECT * FROM conversation_summaries WHERE conversation_id=?").get(conversationId);
        expect(summary).toMatchObject({
          conversation_id: conversationId,
          title: "Codex fixture",
          step_count: 6,
          status: "CASCADE_RUN_STATUS_IDLE",
          project_id: "5997dbfd-9b93-4748-b61c-9bc954cf5931",
          app_data_dir: "antigravity",
        });
        expect(JSON.parse(summary.workspace_uris)[0]).toBe(pathToFileURL(cwd).href);
        expect(Buffer.from(summary.raw_summary).length).toBeGreaterThan(0);
        const rawSummary = decodeFields(Buffer.from(summary.raw_summary));
        expect(textField(rawSummary, 1)).toBe("Codex fixture");
        expect(varintField(rawSummary, 2)).toBe(6);
      } finally {
        summaries.close();
      }

      await expect(installNativeConversation(targetRoot, build, {
        conversationId,
        trajectoryId,
        title: "Codex fixture",
        targetPath: cwd,
        timestamp: "2026-01-01T00:00:03.000Z",
      })).rejects.toMatchObject({ code: "TARGET_WRITE_CONFLICT" });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps injected AGENTS context out of the conversation preview", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-antigravity-title-"));
    try {
      const { ir, cwd } = await codexFixture(root);
      const contextEntry = {
        ...ir.entries[0],
        id: "injected-context",
        seq: 0,
        role: "user" as const,
        blocks: [{ type: "text" as const, text: "# AGENTS.md instructions for E:\\workspace" }],
      };
      const build = buildNativeConversation({
        ...ir,
        entries: [contextEntry, ...ir.entries.map((entry, index) => ({ ...entry, seq: index + 1 }))],
      }, {
        title: "fixture",
        targetPath: cwd,
        timestamp: "2026-01-01T00:00:03.000Z",
      });
      expect(build.preview).toBe("运行 pwd");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses error status 7 for failed generic tool results", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-antigravity-native-error-"));
    try {
      const { ir, cwd } = await codexFixture(root);
      const failed = IRSchema.parse({
        ...ir,
        entries: ir.entries.map((entry) => ({
          ...entry,
          blocks: entry.blocks.map((block) => block.type === "tool_result" ? { ...block, isError: true } : block),
        })),
      });
      const build = buildNativeConversation(failed, {
        conversationId: "11111111-1111-4111-8111-111111111111",
        trajectoryId: "22222222-2222-4222-8222-222222222222",
        title: "failed tool",
        targetPath: cwd,
        timestamp: "2026-01-01T00:00:03.000Z",
      });
      const targetRoot = path.join(root, "target-error");
      const installed = await installNativeConversation(targetRoot, build, {
        conversationId: build.conversationId,
        trajectoryId: build.trajectoryId,
        title: "failed tool",
        targetPath: cwd,
        timestamp: "2026-01-01T00:00:03.000Z",
      });
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const db = new DatabaseSync(installed.conversationPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT status FROM steps WHERE step_type=132").get();
        expect(row.status).toBe(7);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
