import { describe, expect, it } from "vitest";

import { enabledScreens, qualitySettings } from "./mount";
import { defaultScreens } from "./ui/screens";

const ids = (quality: boolean, editTours: boolean) => enabledScreens(defaultScreens, quality, editTours).map((screen) => screen.id);

describe("qualitySettings", () => {
  it("is off unless asked for", () => {
    expect(qualitySettings(undefined)).toBeNull();
    expect(qualitySettings(false)).toBeNull();
  });

  it("turns on tours by default", () => {
    expect(qualitySettings(true)).toEqual({ tours: true, report: undefined, actions: undefined, validation: undefined });
    expect(qualitySettings({})).toMatchObject({ tours: true });
  });

  it("keeps what the host chose, and ignores the retired upload option", () => {
    const report = async () => null;
    const validation = { status: async () => ({ state: "not-available" as const }), run: async () => Promise.reject(), report: async () => ({ report: null }) };
    expect(qualitySettings({ tours: false, upload: true, report, validation })).toEqual({ tours: false, report, actions: undefined, validation });
  });
});

describe("enabledScreens", () => {
  it("leaves out Quality and Tours by default", () => {
    expect(ids(false, false)).not.toContain("quality");
    expect(ids(false, false)).not.toContain("tours");
  });

  it("offers Quality without Tours to a host", () => {
    expect(ids(true, false)).toContain("quality");
    expect(ids(true, false)).not.toContain("tours");
  });

  it("offers Tours only where tours are written", () => {
    expect(ids(true, true)).toEqual(expect.arrayContaining(["quality", "tours"]));
  });

  it("keeps every other screen", () => {
    const others = defaultScreens.map((screen) => screen.id).filter((id) => id !== "quality" && id !== "tours");
    expect(ids(false, false)).toEqual(others);
  });
});
