import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isPathInside,
  resolveRuntimeRoot,
  sanitizePluginEnvironment,
  type PluginRuntimePolicy,
} from "../src/runtime-guards.js";

describe("plugin runtime policy", () => {
  it("rejects sibling prefixes and accepts descendants", () => {
    const root = path.resolve("C:/harness/plugin");
    expect(isPathInside(root, path.join(root, "dist/index.js"))).toBe(true);
    expect(isPathInside(root, path.resolve("C:/harness/plugin-other/index.js"))).toBe(false);
    expect(isPathInside(root, path.resolve("C:/harness"))).toBe(false);
  });

  it("expands home and resolves relative fs roots against the plugin directory", () => {
    const pluginRoot = path.resolve("C:/harness/plugin");
    expect(resolveRuntimeRoot(pluginRoot, "./data")).toBe(path.join(pluginRoot, "data"));
    expect(resolveRuntimeRoot(pluginRoot, "~")).toBe(path.resolve(process.env.HOME ?? process.env.USERPROFILE ?? pluginRoot));
  });

  it("passes only safe environment keys by default", () => {
    const policy: PluginRuntimePolicy = {
      permissions: [],
      pluginRoot: "C:/harness/plugin",
      dataRoot: "C:/harness/plugin/.harnessbridge",
      fs: { readRoots: [], writeRoots: [] },
      env: { inherit: false, allowedKeys: ["PLUGIN_TOKEN"] },
      network: { allowHosts: [] },
    };
    const env = sanitizePluginEnvironment({
      PATH: "C:/bin",
      HOME: "C:/Users/test",
      PLUGIN_TOKEN: "plugin-secret",
      HARNESSBRIDGE_TEST_SECRET: "host-secret",
      NODE_OPTIONS: "--inspect",
    }, policy, {
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: "{\"ok\":true}",
    });

    expect(env.PATH).toBe("C:/bin");
    expect(env.PLUGIN_TOKEN).toBe("plugin-secret");
    expect(env.HARNESSBRIDGE_TEST_SECRET).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG).toBe("{\"ok\":true}");
  });

  it("inherits host environment only with env.read while still blocking loader injection", () => {
    const policy: PluginRuntimePolicy = {
      permissions: ["env.read"],
      pluginRoot: "C:/harness/plugin",
      dataRoot: "C:/harness/plugin/.harnessbridge",
      fs: { readRoots: [], writeRoots: [] },
      env: { inherit: true, allowedKeys: [] },
      network: { allowHosts: [] },
    };
    const env = sanitizePluginEnvironment({
      HARNESSBRIDGE_TEST_SECRET: "host-secret",
      NODE_OPTIONS: "--inspect",
      NODE_PATH: "C:/inject",
    }, policy);

    expect(env.HARNESSBRIDGE_TEST_SECRET).toBe("host-secret");
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.NODE_PATH).toBeUndefined();
  });
});
