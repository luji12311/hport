import { describe, expect, it } from "vitest";
import { assertWithinRoot, pathRefToNative, toPathRef } from "../src/common.js";

describe("PathRef", () => {
  it("classifies Windows, WSL, UNC and POSIX paths", () => {
    expect(toPathRef("C:\\workspace\\repo").namespace).toBe("windows");
    expect(toPathRef("/home/user/repo").namespace).toBe("posix");
    expect(toPathRef("\\\\server\\share\\repo").namespace).toBe("unc");

    const wsl = toPathRef("\\\\wsl.localhost\\Ubuntu\\home\\user\\repo");
    expect(wsl).toMatchObject({ namespace: "wsl", distro: "Ubuntu", absolutePath: "/home/user/repo" });
    expect(pathRefToNative(wsl)).toBe("\\\\wsl.localhost\\Ubuntu\\home\\user\\repo");
  });

  it("rejects paths that escape the allowed root", async () => {
    await expect(assertWithinRoot("C:\\allowed", "C:\\allowed\\..\\escape")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(assertWithinRoot("C:\\allowed", "C:\\allowed\\child")).resolves.toBe("C:\\allowed\\child");
  });
});
