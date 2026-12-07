import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { applyTheme, clearTheme, themeProperties, tokenProperty, type ThemeTokens } from "./theme";

/** A stand-in for an element: vitest gives these tests no document. */
function fakeRoot() {
  const style = new Map<string, string>();
  const attributes = new Map<string, string>();
  return {
    style: {
      setProperty: (name: string, value: string) => style.set(name, value),
      removeProperty: (name: string) => style.delete(name),
    },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    styleMap: style,
    attributes,
  };
}

describe("tokenProperty", () => {
  it("turns a token name into its custom property", () => {
    expect(tokenProperty("accent")).toBe("--accent");
    expect(tokenProperty("accentHover")).toBe("--accent-hover");
    expect(tokenProperty("radiusLg")).toBe("--radius-lg");
  });

  it("names only properties the stylesheet declares", () => {
    const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");
    const tokens: Array<keyof ThemeTokens> = [
      "bg", "panel", "border", "text", "muted", "accent", "accentHover", "accentContrast",
      "accentBg", "chipBg", "hoverBg", "success", "warning", "error", "overlay",
      "shadowColor", "sevErr", "sevErrBg", "sevWarn", "sevWarnBg", "sevInfo", "sevInfoBg",
      "mark", "markBg", "markContrast", "radius", "radiusLg", "font",
    ];
    for (const token of tokens) expect(css).toContain(`${tokenProperty(token)}:`);
  });
});

describe("themeProperties", () => {
  it("sets the tokens given and nothing else", () => {
    expect(themeProperties({ tokens: { accent: "#3959fa", font: "Mulish" } })).toEqual({
      "--accent": "#3959fa",
      "--font": "Mulish",
    });
  });

  it("skips empty values, so they keep the preset", () => {
    expect(themeProperties({ tokens: { accent: " " } })).toEqual({});
    expect(themeProperties(undefined)).toEqual({});
  });
});

describe("applyTheme", () => {
  it("sets the mode and the tokens on the root", () => {
    const root = fakeRoot();
    applyTheme(root as unknown as Element, { mode: "dark", tokens: { accent: "#3959fa" } });
    expect(root.attributes.get("data-gtfs-theme")).toBe("dark");
    expect(root.styleMap.get("--accent")).toBe("#3959fa");
  });

  it("replaces the previous theme rather than merging into it", () => {
    const root = fakeRoot();
    applyTheme(root as unknown as Element, { mode: "dark", tokens: { accent: "#3959fa" } });
    applyTheme(root as unknown as Element, { tokens: { panel: "#fff" } });
    expect(root.attributes.has("data-gtfs-theme")).toBe(false);
    expect(root.styleMap.has("--accent")).toBe(false);
    expect(root.styleMap.get("--panel")).toBe("#fff");
  });

  it("leaves a root alone that another viewer has themed since", () => {
    const root = fakeRoot();
    const first = {};
    const second = {};
    applyTheme(root as unknown as Element, { mode: "dark" }, first);
    applyTheme(root as unknown as Element, { mode: "auto", tokens: { accent: "#3959fa" } }, second);
    clearTheme(root as unknown as Element, first);
    expect(root.attributes.get("data-gtfs-theme")).toBe("auto");
    expect(root.styleMap.get("--accent")).toBe("#3959fa");
    clearTheme(root as unknown as Element, second);
    expect(root.attributes.size).toBe(0);
  });

  it("takes everything back on clear", () => {
    const root = fakeRoot();
    applyTheme(root as unknown as Element, { mode: "auto", tokens: { accent: "#3959fa" } });
    clearTheme(root as unknown as Element);
    expect(root.attributes.size).toBe(0);
    expect(root.styleMap.size).toBe(0);
  });
});
