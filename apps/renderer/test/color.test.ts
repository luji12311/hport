import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCENT_COLOR,
  applyAccentColor,
  mixHexColor,
  normalizeHexColor,
} from "../src/lib/color.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("color utilities", () => {
  describe("DEFAULT_ACCENT_COLOR", () => {
    it("exposes the default accent used by normalization", () => {
      expect(DEFAULT_ACCENT_COLOR).toBe("#0e6f7c");
      expect(normalizeHexColor(undefined)).toBe(DEFAULT_ACCENT_COLOR);
    });
  });

  describe("normalizeHexColor", () => {
    it.each([
      ["#AABBCC", "#aabbcc"],
      ["aabbcc", "#aabbcc"],
      ["  #Ab12Cd  ", "#ab12cd"],
      ["#000000", "#000000"],
      ["#ffffff", "#ffffff"],
    ])("normalizes %j to %j", (input, expected) => {
      expect(normalizeHexColor(input)).toBe(expected);
    });

    it.each([
      undefined,
      "",
      "   ",
      "#abc",
      "#aabbccdd",
      "#gg0000",
      "red",
      "##aabbcc",
    ])("falls back to the default accent for %j", (input) => {
      expect(normalizeHexColor(input)).toBe(DEFAULT_ACCENT_COLOR);
    });

    it("returns a supplied fallback unchanged", () => {
      expect(normalizeHexColor("invalid", "#123456")).toBe("#123456");
      expect(normalizeHexColor(undefined, "custom")).toBe("custom");
    });
  });

  describe("mixHexColor", () => {
    it.each([
      ["#ff0000", "#0000ff", 0, "#ff0000"],
      ["#ff0000", "#0000ff", 1, "#0000ff"],
      ["#ff0000", "#0000ff", 0.5, "#800080"],
      ["#000000", "#ffffff", 0.5, "#808080"],
      ["#000000", "#ffffff", 0.18, "#2e2e2e"],
      ["#000000", "#010101", 0.5, "#010101"],
    ])("mixes %s toward %s at %s as %s", (from, target, amount, expected) => {
      expect(mixHexColor(from, target, amount)).toBe(expected);
    });

    it("clamps amounts outside the zero-to-one range", () => {
      expect(mixHexColor("#102030", "#405060", -1)).toBe("#102030");
      expect(mixHexColor("#102030", "#405060", 2)).toBe("#405060");
    });

    it("normalizes inputs and uses the default accent for invalid colors", () => {
      expect(mixHexColor("AABBCC", "FFFFFF", 0)).toBe("#aabbcc");
      expect(mixHexColor("invalid", "#ffffff", 0)).toBe(DEFAULT_ACCENT_COLOR);
      expect(mixHexColor("#000000", "invalid", 1)).toBe(DEFAULT_ACCENT_COLOR);
    });
  });

  describe("applyAccentColor", () => {
    function mockDocumentStyle() {
      const setProperty = vi.fn();
      const removeProperty = vi.fn();
      vi.stubGlobal("document", {
        documentElement: {
          style: { setProperty, removeProperty },
        },
      });
      return { setProperty, removeProperty };
    }

    it("applies a custom normalized color and all derived CSS variables", () => {
      const { setProperty } = mockDocumentStyle();

      expect(applyAccentColor("  #4C8DFF ")).toBe("#4c8dff");
      expect(setProperty.mock.calls).toEqual([
        ["--accent", "#4c8dff"],
        ["--accent-hover", "#6ca2ff"],
        ["--accent-active", "#4076d6"],
        ["--accent-soft", "rgba(76, 141, 255, 0.14)"],
        ["--accent-foreground", "#ffffff"],
        ["--focus-ring", "#4c8dff"],
        ["--text-link", "#4c8dff"],
      ]);
    });

    it("lets theme tokens drive the default accent", () => {
      const { setProperty, removeProperty } = mockDocumentStyle();

      expect(applyAccentColor(undefined)).toBe(DEFAULT_ACCENT_COLOR);
      expect(applyAccentColor("invalid")).toBe(DEFAULT_ACCENT_COLOR);
      expect(setProperty).not.toHaveBeenCalled();
      expect(removeProperty).toHaveBeenCalledTimes(14);
      expect(removeProperty).toHaveBeenNthCalledWith(1, "--accent");
      expect(removeProperty).toHaveBeenNthCalledWith(8, "--accent");
    });

    it.each([
      ["#000000", "#ffffff"],
      ["#ffffff", "#08111a"],
    ])("selects the readable foreground for %s", (input, foreground) => {
      const { setProperty } = mockDocumentStyle();

      applyAccentColor(input);

      expect(setProperty).toHaveBeenCalledWith("--accent-foreground", foreground);
    });
  });
});
