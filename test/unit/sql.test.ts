import { id, ids, str, strings } from "../../functions/lib/sql";
import { customerMatch, itemsBySku } from "../../functions/lib/queries";

describe("SuiteQL values", () => {
  it("quotes strings with their quotes doubled", () => {
    expect(str("O'Brien")).toBe("'O''Brien'");
    expect(customerMatch("swell-acc-1", "x' OR '1'='1")).toContain("LOWER(email) = 'x'' or ''1''=''1'");
  });

  it("refuses ids that are not numbers", () => {
    expect(id("123")).toBe("123");
    expect(() => id("1 OR 1=1")).toThrow(/internal ID/);
    expect(ids([])).toBe("NULL");
    expect(strings([])).toBe("NULL");
  });

  it("lists each SKU once", () => {
    expect(itemsBySku("itemid", ["A", "B", "A"])).toBe("SELECT id, itemid AS sku, isinactive FROM item WHERE itemid IN ('A', 'B')");
  });
});
