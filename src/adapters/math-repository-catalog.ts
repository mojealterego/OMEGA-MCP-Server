import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export interface MathRepositoryRecord {
  readonly id: string;
  readonly section: string;
  readonly name: string;
  readonly description: string;
  readonly url: string;
  readonly membership: "owned_candidate" | "external";
  readonly mathematical_scope: "direct" | "support" | "unclassified";
  readonly requires_review: boolean;
  readonly integration_status: "catalog_only";
  readonly verification_status: "not_audited";
}

export interface MathRepositorySearch {
  readonly query?: string;
  readonly section?: string;
  readonly membership?: "owned_candidate" | "external";
  readonly mathematicalScope?: "direct" | "support" | "unclassified";
  readonly limit?: number;
}

export interface MathRepositoryCatalogResult {
  readonly metadata: {
    readonly asOfDate: "2026-12-24";
    readonly sourceFile: string;
    readonly sourceSha256: string;
    readonly account: "mojealterego";
    readonly isGloballyExhaustive: false;
  };
  readonly totalRecords: number;
  readonly matchedRecords: number;
  readonly returnedRecords: number;
  readonly records: readonly MathRepositoryRecord[];
}

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const SOURCE_FILE = "docs/MATH_REPOSITORY_CATALOG_SOURCE.md";
const EXPECTED_SOURCE_SHA256 = "dc267979b77e6096840e39dcf12e15184af5cf8a4d44b45c923a4e0c95dfb146";

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map(cell => cell.trim());
}

function validateSearch(input: MathRepositorySearch): { query: string; section: string; limit: number } {
  const query = input.query?.trim().toLocaleLowerCase("en-US") ?? "";
  const section = input.section?.trim().toLocaleLowerCase("en-US") ?? "";
  const limit = input.limit ?? 25;
  if (query.length > 160) throw new Error("Math catalog query exceeds 160 characters");
  if (section.length > 160) throw new Error("Math catalog section exceeds 160 characters");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Math catalog limit must be an integer from 1 to 100");
  }
  return { query, section, limit };
}

export function parseMathRepositoryCatalog(markdown: string, sourceSha256 = EXPECTED_SOURCE_SHA256): MathRepositoryCatalogResult {
  if (typeof markdown !== "string" || Buffer.byteLength(markdown, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error("Math repository source is invalid or exceeds 2 MiB");
  }
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error("Math repository source digest is invalid");
  const lines = markdown.split(/\\r?\\n/);
  let section = "";
  const records: MathRepositoryRecord[] = [];
  for (const line of lines) {
    const heading = /^(#{1,3})\\s+(.+)$/.exec(line);
    if (heading) {
      section = heading[2]?.trim() ?? "";
      continue;
    }
    if (!line.startsWith("|") || /^\\|\\s*:?-{2,}/.test(line) || /Repozytorium\\s*\\|/.test(line)) continue;
    const cells = splitTableRow(line);
    if (cells.length !== 3 || !/^https:\\/\\//.test(cells[2] ?? "")) continue;
    const name = (cells[0] ?? "").replace(/^\\*\\*(.*)\\*\\*$/, "$1").trim();
    const description = cells[1] ?? "";
    const url = cells[2] ?? "";
    if (!name || !description || url.length > 2048) continue;
    const lowerDescription = description.toLocaleLowerCase("pl-PL");
    const own = lowerDescription.includes("[własne");
    const direct = lowerDescription.includes("[bezpośrednie");
    const support = lowerDescription.includes("[wsparcie");
    records.push(Object.freeze({
      id: `mathrepo-${String(records.length + 1).padStart(3, "0")}`,
      section,
      name,
      description,
      url,
      membership: own ? "owned_candidate" : "external",
      mathematical_scope: direct ? "direct" : support ? "support" : "unclassified",
      requires_review: lowerDescription.includes("do weryfikacji") || lowerDescription.includes("do sprawdzenia"),
      integration_status: "catalog_only",
      verification_status: "not_audited"
    }));
  }
  if (records.length !== 144) throw new Error(`Math repository source yielded ${records.length} rows; expected 144`);
  return Object.freeze({
    metadata: Object.freeze({
      asOfDate: "2026-12-24",
      sourceFile: SOURCE_FILE,
      sourceSha256,
      account: "mojealterego",
      isGloballyExhaustive: false
    }),
    totalRecords: records.length,
    matchedRecords: records.length,
    returnedRecords: records.length,
    records: Object.freeze(records)
  });
}

export function searchMathRepositoryCatalog(
  catalog: MathRepositoryCatalogResult,
  input: MathRepositorySearch = {}
) {
  const { query, section, limit } = validateSearch(input);
  const filtered = catalog.records.filter(record => {
    if (input.membership !== undefined && record.membership !== input.membership) return false;
    if (input.mathematicalScope !== undefined && record.mathematical_scope !== input.mathematicalScope) return false;
    if (section && !record.section.toLocaleLowerCase("en-US").includes(section)) return false;
    if (!query) return true;
    return `${record.name} ${record.description} ${record.section} ${record.url}`.toLocaleLowerCase("en-US").includes(query);
  });
  return Object.freeze({
    metadata: catalog.metadata,
    totalRecords: catalog.totalRecords,
    matchedRecords: filtered.length,
    returnedRecords: Math.min(filtered.length, limit),
    records: Object.freeze(filtered.slice(0, limit))
  });
}

export function getMathRepositorySections(catalog: MathRepositoryCatalogResult): readonly string[] {
  return Object.freeze([...new Set(catalog.records.map(record => record.section))]);
}

export async function loadMathRepositoryCatalog(
  env: NodeJS.ProcessEnv = process.env,
  workingDirectory = process.cwd()
): Promise<MathRepositoryCatalogResult> {
  const configured = env.OMEGA_MATH_REPOSITORY_CATALOG_PATH;
  if (configured !== undefined && configured.trim() !== "" && !isAbsolute(configured)) {
    throw new Error("OMEGA_MATH_REPOSITORY_CATALOG_PATH must be absolute");
  }
  const candidate = configured && configured.trim() !== ""
    ? configured
    : resolve(workingDirectory, SOURCE_FILE);
  const sourcePath = await realpath(candidate);
  const fileStat = await stat(sourcePath);
  if (!fileStat.isFile() || fileStat.size > MAX_SOURCE_BYTES) throw new Error("Math repository source file is not a bounded regular file");
  const source = await readFile(sourcePath);
  const digest = createHash("sha256").update(source).digest("hex");
  if (configured === undefined && digest !== EXPECTED_SOURCE_SHA256) {
    throw new Error("Bundled math repository catalog checksum does not match the reviewed source");
  }
  return parseMathRepositoryCatalog(source.toString("utf8"), digest);
}
