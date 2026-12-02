import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export async function createCursorFixture(temp) {
  const userRoot = path.join(temp, "Cursor", "User");
  const globalStorage = path.join(userRoot, "globalStorage");
  const dbPath = path.join(globalStorage, "state.vscdb");
  const workspaceId = "ws-1";
  const workspacePath = path.join(temp, "workspace");
  const workspaceStorage = path.join(userRoot, "workspaceStorage", workspaceId);
  const installRoot = path.join(temp, "CursorInstall");
  const appRoot = path.join(installRoot, "resources", "app");
  const composerId = "11111111-1111-4111-8111-111111111111";
  const createdAt = 1767225600000;
  const updatedAt = 1767225660000;

  await fs.mkdir(globalStorage, { recursive: true });
  await fs.mkdir(workspaceStorage, { recursive: true });
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.mkdir(appRoot, { recursive: true });
  await fs.writeFile(path.join(appRoot, "product.json"), JSON.stringify({ nameShort: "Cursor", version: "3.31.15" }), "utf8");
  await fs.writeFile(path.join(workspaceStorage, "workspace.json"), JSON.stringify({ folder: pathToFileURL(workspacePath).href }), "utf8");

  const uri = { fsPath: workspacePath, external: pathToFileURL(workspacePath).href, path: workspacePath.replace(/\\/g, "/"), scheme: "file" };
  const headerValue = {
    type: "head",
    composerId,
    name: "Cursor fixture session",
    createdAt,
    lastUpdatedAt: updatedAt,
    unifiedMode: "agent",
    isDraft: false,
    isArchived: false,
    workspaceIdentifier: { id: workspaceId, uri },
    agentLocation: { type: "local", environment: { id: workspaceId, uri }, status: "active" },
  };
  const composerData = {
    _v: 18,
    composerId,
    name: "Cursor fixture session",
    createdAt,
    lastUpdatedAt: updatedAt,
    unifiedMode: "agent",
    modelConfig: { modelName: "fixture-model" },
    fullConversationHeadersOnly: [],
    conversationMap: {},
    headerLog: { chunkSize: 256, chunkCount: 1, count: 5, generation: "fixture-generation" },
    context: { fileSelections: [], selectedImages: [], selectedDocuments: [], folderSelections: [], selections: [] },
    subagentComposerIds: [],
  };

  const bubbles = [
    {
      bubbleId: "u1",
      type: 1,
      _v: 3,
      createdAt: "2026-01-01T00:00:01.000Z",
      text: "hello cursor",
      richText: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hello cursor" }] }] }),
      images: [{ name: "pixel.png", mimeType: "image/png", data: "data:image/png;base64,aGVsbG8=" }],
      context: { selectedDocuments: [{ name: "notes.txt", fsPath: path.join(temp, "outside", "notes.txt") }] },
      tokenCount: { inputTokens: 3, outputTokens: 0 },
    },
    {
      bubbleId: "a1",
      type: 2,
      _v: 3,
      createdAt: "2026-01-01T00:00:02.000Z",
      text: "hello from assistant",
      modelInfo: { modelName: "fixture-model" },
      tokenCount: { inputTokens: 4, outputTokens: 5 },
    },
    {
      bubbleId: "t1",
      type: 2,
      _v: 3,
      createdAt: "2026-01-01T00:00:03.000Z",
      text: "",
      toolFormerData: {
        name: "read_file_v2",
        toolCallId: "call-1",
        status: "completed",
        params: JSON.stringify({ targetFile: "README.md" }),
        result: JSON.stringify({ totalLinesInFile: 2 }),
      },
    },
    {
      bubbleId: "r1",
      type: 2,
      _v: 3,
      createdAt: "2026-01-01T00:00:04.000Z",
      text: "",
      thinking: { text: "reasoning text", signature: "signature-1" },
      allThinkingBlocks: [],
    },
    {
      bubbleId: "o1",
      type: 2,
      _v: 3,
      createdAt: "2026-01-01T00:00:05.000Z",
      text: "",
      thinking: { signature: "opaque-signature" },
      allThinkingBlocks: [],
    },
    {
      bubbleId: "x1",
      type: 2,
      _v: 3,
      createdAt: "2026-01-01T00:00:06.000Z",
      text: "must stay unlisted",
    },
  ];

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      recency INTEGER,
      checkpointAt INTEGER,
      subagentTypeName TEXT,
      value TEXT
    );
    CREATE TABLE cursorDiskKV (key TEXT, value BLOB);
  `);
  db.prepare("INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    composerId,
    workspaceId,
    createdAt,
    updatedAt,
    0,
    0,
    updatedAt,
    null,
    "",
    JSON.stringify(headerValue),
  );
  const insert = db.prepare("INSERT INTO cursorDiskKV(key, value) VALUES (?, ?)");
  insert.run(`composerData:${composerId}`, JSON.stringify(composerData));
  insert.run(`composerConvHeaders:${composerId}:000000`, JSON.stringify(bubbles.slice(0, 5).map((bubble) => ({
    bubbleId: bubble.bubbleId,
    type: bubble.type,
    createdAt: bubble.createdAt,
    grouping: { isRenderable: true, hasText: Boolean(bubble.text), toolDisplayComputed: true },
  }))));
  for (const bubble of bubbles) insert.run(`bubbleId:${composerId}:${bubble.bubbleId}`, JSON.stringify(bubble));
  db.close();

  return {
    temp,
    userRoot,
    dbPath,
    workspaceRoot: path.join(userRoot, "workspaceStorage"),
    workspaceId,
    workspacePath,
    installRoot,
    composerId,
    ref: { pluginId: "com.harnessbridge.plugin.cursor", nativeId: composerId, metadata: { root: userRoot } },
  };
}

export async function hashFile(filePath) {
  return createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
}
