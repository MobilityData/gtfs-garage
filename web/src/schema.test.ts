import { describe, expect, it } from "vitest";

import { columnInfo, missingFiles, schemaTables } from "./schema";

/**
 * licenses.txt, which GTFS adopted alongside gtfs-validator 9. A browser source
 * has no server to ask, so what it says about the file comes from here.
 */
describe("licenses.txt", () => {
  const present = {
    licenses: ["licensed_table_name", "license_spdx_id", "custom_license_url"],
  };

  it("is an optional file", () => {
    expect(schemaTables.licenses.presence).toBe("optional");
    expect(missingFiles({}).map((file) => file.name)).not.toContain("licenses");
  });

  it("makes each identifier conditional on the other", () => {
    const spdx = columnInfo("licenses", "license_spdx_id", present);
    const custom = columnInfo("licenses", "custom_license_url", present);

    expect(spdx.type).toBe("SPDX_ID");
    expect(spdx.required).toBe("conditional");
    expect(spdx.condition).toBe("Required if custom_license_url is empty. Forbidden otherwise.");
    expect(spdx.type_description).toContain("SPDX");
    expect(custom.type).toBe("URL");
    expect(custom.condition).toBe("Required if license_spdx_id is empty. Forbidden otherwise.");
  });

  it("keys the file on a table name that may be empty", () => {
    const key = columnInfo("licenses", "licensed_table_name", present);
    expect(key.required).toBeNull();
    expect(key.related).toEqual([]);
  });
});
