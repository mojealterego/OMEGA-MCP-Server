import type { ResearchClaim, ResearchEvidence, ResearchReport } from "./engine.js";

function escapeInline(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/[*_{}\[\]()#+.!|<>~-]/g, "\\$&").replace(/\r?\n/g, " ");
}
function renderClaim(claim: ResearchClaim): string {
  return "- **" + claim.verdict.toUpperCase() + "** — " + escapeInline(claim.statement) +
    "\n  - Confidence: " + claim.confidence.toFixed(3) +
    "\n  - Evidence IDs: " + (claim.evidenceIds.length ? claim.evidenceIds.map(escapeInline).join(", ") : "none") +
    "\n  - Rationale: " + escapeInline(claim.rationale);
}
function renderEvidence(item: ResearchEvidence): string {
  return "- **" + escapeInline(item.id) + "** — " + escapeInline(item.title) +
    " (" + item.kind + ")\n  - Reference: " + escapeInline(item.reference) +
    (item.excerpt.length ? "\n  - Excerpt: " + escapeInline(item.excerpt) : "");
}

export function renderResearchReportMarkdown(report: ResearchReport): string {
  const section = (title: string, claims: readonly ResearchClaim[]): string =>
    "## " + title + "\n\n" + (claims.length ? claims.map(renderClaim).join("\n\n") : "No entries.");
  return [
    "# " + escapeInline(report.title),
    "",
    "**Session:** " + escapeInline(report.sessionId),
    "**Generated:** " + escapeInline(report.generatedAt),
    "**Phase completion:** " + report.completion.completedPhases + "/" + report.completion.totalPhases +
      " (" + Math.round(report.completion.ratio * 100) + "%)",
    "",
    "## Executive summary",
    "",
    escapeInline(report.executiveSummary),
    "",
    section("Verified findings", report.verifiedFindings),
    "",
    section("Contradicted findings", report.contradictedFindings),
    "",
    section("Unverified findings", report.unverifiedFindings),
    "",
    "## Evidence register",
    "",
    report.evidenceRegister.length ? report.evidenceRegister.map(renderEvidence).join("\n\n") : "No evidence registered.",
    "",
    "## Gaps",
    "",
    report.gaps.length ? report.gaps.map(item => "- " + escapeInline(item)).join("\n") : "No gaps recorded.",
    "",
    "## Next actions",
    "",
    report.nextActions.map(item => "- " + escapeInline(item)).join("\n"),
    "",
    "## Integrity note",
    "",
    escapeInline(report.integrityNote),
    ""
  ].join("\n");
}
