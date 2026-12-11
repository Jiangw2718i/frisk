import type { Verdict } from "../types.js";
import type {
  AuditFinding,
  AuditOptions,
  AuditTargetResult,
  McpServerEntry,
  NpmAuditData,
  OsvAdvisory,
} from "./types.js";

const LARGE_TREE_THRESHOLD = 100;

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

export interface ScoreAuditInput {
  target: string;
  server?: McpServerEntry;
  npm?: NpmAuditData;
  advisories: OsvAdvisory[];
  options?: AuditOptions;
}

/**
 * Deterministic scoring for an MCP server or npm package audit.
 */
export function scoreAuditTarget(input: ScoreAuditInput): AuditTargetResult {
  const { target, server, npm, advisories, options } = input;
  const minAgeDays = options?.minAgeDays ?? 14;

  const findings: AuditFinding[] = [];
  let score = 100;
  let hardBlock = false;
  let forceReview = false;

  // 1. Remote HTTP transport check
  if (server?.transport === "http" && server.url) {
    if (server.url.startsWith("http://") && !isLocalhostUrl(server.url)) {
      hardBlock = true;
      score -= 60;
      findings.push({
        severity: "high",
        code: "insecure_http_transport",
        message: `Remote MCP server uses plaintext HTTP (${server.url}) instead of HTTPS`,
      });
    }
  }

  // 2. Unpinned npm specifier (e.g. `npx -y some-pkg` without exact @x.y.z)
  if (server?.npm && !server.npm.pinned) {
    forceReview = true;
    score -= 20;
    const shown = server.npm.versionSpec
      ? `${server.npm.name}@${server.npm.versionSpec}`
      : server.npm.name;
    findings.push({
      severity: "medium",
      code: "unpinned_version",
      message: `Unpinned package specifier (${shown}): every run can pull a newly published version`,
    });
  }

  // 3. OSV malware & vulnerabilities
  const malware = advisories.filter((a) => a.isMalware);
  const vulns = advisories.filter((a) => !a.isMalware);

  if (malware.length > 0) {
    hardBlock = true;
    score = 0;
    const sample = malware
      .slice(0, 3)
      .map((m) => `${m.id} (${m.packageName}@${m.version})`)
      .join(", ");
    findings.push({
      severity: "high",
      code: "osv_malware",
      message: `Malware advisory matched in dependency tree: ${sample}`,
    });
  }

  if (vulns.length > 0) {
    forceReview = true;
    score -= Math.min(40, vulns.length * 15);
    const sample = vulns
      .slice(0, 3)
      .map((v) => `${v.id} (${v.packageName}@${v.version})`)
      .join(", ");
    const suffix = vulns.length > 3 ? ` (+${vulns.length - 3} more)` : "";
    findings.push({
      severity: "medium",
      code: "osv_vulnerability",
      message: `${vulns.length} known OSV ${vulns.length === 1 ? "advisory" : "advisories"}: ${sample}${suffix}`,
    });
  }

  // 4. npm supply-chain signals
  if (npm) {
    if (npm.installScriptPackages.length > 0) {
      forceReview = true;
      score -= 20;
      const sample = npm.installScriptPackages.slice(0, 3).join(", ");
      const suffix =
        npm.installScriptPackages.length > 3
          ? ` (+${npm.installScriptPackages.length - 3} more)`
          : "";
      findings.push({
        severity: "medium",
        code: "install_scripts",
        message: `${npm.installScriptPackages.length} package(s) run install lifecycle scripts: ${sample}${suffix}`,
      });
    }

    if (npm.ageDays !== undefined && npm.ageDays < minAgeDays) {
      forceReview = true;
      score -= 15;
      findings.push({
        severity: "medium",
        code: "recent_release",
        message: `${npm.packageName}@${npm.resolvedVersion} was published ${npm.ageDays}d ago (under ${minAgeDays}d release-age floor)`,
      });
    }

    if (
      npm.httpFrameworks.length > 0 &&
      (!server || server.transport === "stdio")
    ) {
      score -= 10;
      findings.push({
        severity: "low",
        code: "http_framework_in_stdio",
        message: `Pulls HTTP framework (${npm.httpFrameworks.join(", ")}) into a stdio package`,
      });
    }

    if (npm.totalPackages > LARGE_TREE_THRESHOLD) {
      score -= 10;
      const countLabel = npm.truncated
        ? `${npm.totalPackages}+`
        : `${npm.totalPackages}`;
      findings.push({
        severity: "low",
        code: "large_dependency_tree",
        message: `Large dependency tree (${countLabel} packages; MCP ecosystem median is 94)`,
      });
    }
  }

  const clampedScore = Math.max(0, Math.min(100, score));

  let verdict: Verdict;
  if (hardBlock || clampedScore < 40) {
    verdict = "block";
  } else if (forceReview || clampedScore < 80) {
    verdict = "review";
  } else {
    verdict = "allow";
  }

  const reasons =
    findings.length > 0
      ? findings.map((f) => f.message)
      : [
          npm
            ? `Clean: ${npm.totalPackages} package(s), 0 install scripts, 0 OSV advisories`
            : "No issues found by static checks",
        ];

  return {
    target,
    verdict,
    trustScore: clampedScore,
    allowed: verdict === "allow",
    reasons,
    findings,
    server,
    npm,
    advisories,
  };
}
