import { describe, expect, it } from "vitest";
import { validateMigrationRequest } from "../src/main/validation";

describe("migration request validation", () => {
  it("keeps top-level target mode when options omit it", () => {
    const request = validateMigrationRequest({
      sourceId: "codex",
      targetId: "claude-code",
      conversationIds: ["codex:session-1"],
      targetMode: "custom-path",
      targetPath: "E:/workspace",
      options: {
        duplicatePolicy: "copy",
        backup: true,
        sensitiveInfo: "prompt",
        concurrency: 1,
        failurePolicy: "pause",
      },
    });
    expect(request.targetMode).toBe("custom-path");
    expect(request.targetPath).toBe("E:/workspace");
    expect(request.options.targetMode).toBeUndefined();
  });
});
