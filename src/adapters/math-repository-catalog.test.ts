import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  getMathRepositorySections,
  parseMathRepositoryCatalog,
  searchMathRepositoryCatalog
} from "./math-repository-catalog.js";

async function loadFixture() {
  const source = await readFile(resolve(process.cwd(), "docs/MATH_REPOSITORY_CATALOG_SOURCE.md"), "utf8");
  return parseMathRepositoryCatalog(source);
}

describe("mathematical repository catalog", () => {
  it("loads all 144 source-derived repository records without promoting them to verified integrations", async () => {
    const result = await loadFixture();
    const searched = searchMathRepositoryCatalog(result, { limit: 100 });
    expect(result.totalRecords).toBe(144);
    expect(searched.matchedRecords).toBe(144);
    expect(searched.returnedRecords).toBe(100);
    expect(searched.records.every(item => item.integration_status === "catalog_only" && item.verification_status === "not_audited")).toBe(true);
    expect(result.metadata.asOfDate).toBe("2026-12-24");
    expect(result.metadata.isGloballyExhaustive).toBe(false);
  });

  it("filters owned and external mathematical repositories", async () => {
    const catalog = await loadFixture();
    const owned = searchMathRepositoryCatalog(catalog, { membership: "owned_candidate", limit: 100 });
    const external = searchMathRepositoryCatalog(catalog, { membership: "external", limit: 100 });
    expect(owned.matchedRecords).toBeGreaterThan(0);
    expect(external.matchedRecords).toBeGreaterThan(0);
    expect(owned.records.every(item => item.membership === "owned_candidate")).toBe(true);
    expect(external.records.every(item => item.membership === "external")).toBe(true);
  });

  it("supports query and section filtering", async () => {
    const catalog = await loadFixture();
    const lean = searchMathRepositoryCatalog(catalog, { query: "Lean 4", limit: 20 });
    expect(lean.matchedRecords).toBeGreaterThan(0);
    const sections = getMathRepositorySections(catalog);
    expect(sections).toHaveLength(11);
    expect(searchMathRepositoryCatalog(catalog, { section: "optymalizacja", limit: 30 }).matchedRecords).toBeGreaterThan(0);
  });

  it("rejects malformed, truncated and oversized catalogs", async () => {
    const catalog = await loadFixture();
    expect(() => parseMathRepositoryCatalog("# only one heading\n")).toThrow(/expected 144/);
    expect(() => parseMathRepositoryCatalog("x".repeat(2 * 1024 * 1024 + 1))).toThrow(/2 MiB/);
    expect(() => parseMathRepositoryCatalog("# fixture", "bad-digest")).toThrow(/digest/);
    expect(() => searchMathRepositoryCatalog(catalog, { query: "x".repeat(161) })).toThrow(/160 characters/);
    expect(() => searchMathRepositoryCatalog(catalog, { limit: 101 })).toThrow(/1 to 100/);
    expect(() => searchMathRepositoryCatalog(catalog, { limit: 1.5 })).toThrow(/1 to 100/);
  });
});
