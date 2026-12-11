import type { Verdict } from "../types.js";

export type FindingSeverity = "high" | "medium" | "low" | "info";

export interface AuditFinding {
  severity: FindingSeverity;
  code: string;
  message: string;
}

export interface ParsedNpmSpec {
  name: string;
  versionSpec?: string;
  pinned: boolean;
}

export interface McpServerEntry {
  name: string;
  source: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  npm?: ParsedNpmSpec;
  /** Environment variable names only; values are never read or stored. */
  envKeys: string[];
}

export interface ResolvedPackage {
  name: string;
  version: string;
}

export interface NpmAuditData {
  packageName: string;
  resolvedVersion: string;
  publishedAt?: string;
  ageDays?: number;
  totalPackages: number;
  installScriptPackages: string[];
  httpFrameworks: string[];
  truncated: boolean;
  packages: ResolvedPackage[];
}

export interface OsvAdvisory {
  id: string;
  packageName: string;
  version: string;
  isMalware: boolean;
  summary?: string;
}

export interface AuditTargetResult {
  target: string;
  verdict: Verdict;
  trustScore: number;
  allowed: boolean;
  reasons: string[];
  findings: AuditFinding[];
  server?: McpServerEntry;
  npm?: NpmAuditData;
  advisories: OsvAdvisory[];
}

export interface AuditOptions {
  /** Skip all network calls (npm registry and OSV). */
  offline?: boolean;
  /** Maximum dependency resolution depth. Default: 12. */
  maxDepth?: number;
  /** Maximum packages to resolve per server. Default: 300. */
  maxPackages?: number;
  /** Minimum release age in days before flagging fresh releases. Default: 14. */
  minAgeDays?: number;
  /** Custom fetch implementation (for testing or runtimes). */
  fetch?: typeof fetch;
  /** Override npm registry base URL. Default: https://registry.npmjs.org */
  registryUrl?: string;
  /** Override OSV batch API URL. Default: https://api.osv.dev/v1/querybatch */
  osvUrl?: string;
  /** Reference clock for release-age calculations. Default: new Date() */
  now?: Date;
}
