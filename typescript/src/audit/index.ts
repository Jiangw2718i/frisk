import { readFileSync } from "node:fs";
import { discoverConfigPaths, parseMcpConfig, parseNpmSpec } from "./config.js";
import { inspectNpmPackage } from "./npm.js";
import { queryOsvBatch } from "./osv.js";
import { scoreAuditTarget } from "./score.js";
import type {
  AuditOptions,
  AuditTargetResult,
  McpServerEntry,
} from "./types.js";

export {
  discoverConfigPaths,
  extractNpmSpecFromCommand,
  parseMcpConfig,
  parseNpmSpec,
} from "./config.js";
export {
  DEFAULT_NPM_REGISTRY,
  HTTP_FRAMEWORK_PACKAGES,
  inspectNpmPackage,
  resolveVersionFromPackument,
} from "./npm.js";
export { DEFAULT_OSV_BATCH_URL, queryOsvBatch } from "./osv.js";
export { scoreAuditTarget } from "./score.js";
export type {
  AuditFinding,
  AuditOptions,
  AuditTargetResult,
  FindingSeverity,
  McpServerEntry,
  NpmAuditData,
  OsvAdvisory,
  ParsedNpmSpec,
  ResolvedPackage,
} from "./types.js";

/**
 * Audit a single npm package specifier (e.g. `frisk-mcp@0.0.3` or `@scope/mcp-server`).
 */
export async function auditPackage(
  rawSpec: string,
  options: AuditOptions = {},
): Promise<AuditTargetResult> {
  const spec = parseNpmSpec(rawSpec);
  if (!spec) {
    throw new Error(`Invalid npm package specifier: ${rawSpec}`);
  }

  if (options.offline) {
    return scoreAuditTarget({
      target: rawSpec,
      advisories: [],
      options,
    });
  }

  const npm = await inspectNpmPackage(spec, options);
  const advisories = await queryOsvBatch(npm.packages, options);
  return scoreAuditTarget({
    target: `${npm.packageName}@${npm.resolvedVersion}`,
    npm,
    advisories,
    options,
  });
}

/**
 * Audit a single normalized MCP server entry.
 */
export async function auditServerEntry(
  server: McpServerEntry,
  options: AuditOptions = {},
): Promise<AuditTargetResult> {
  if (server.npm && !options.offline) {
    try {
      const npm = await inspectNpmPackage(server.npm, options);
      const advisories = await queryOsvBatch(npm.packages, options);
      return scoreAuditTarget({
        target: server.name,
        server,
        npm,
        advisories,
        options,
      });
    } catch (err) {
      const result = scoreAuditTarget({
        target: server.name,
        server,
        advisories: [],
        options,
      });
      const msg = err instanceof Error ? err.message : String(err);
      result.findings.push({
        severity: "info",
        code: "registry_lookup_failed",
        message: `npm lookup skipped: ${msg}`,
      });
      result.reasons = result.findings.map((f) => f.message);
      return result;
    }
  }

  return scoreAuditTarget({
    target: server.name,
    server,
    advisories: [],
    options,
  });
}

/**
 * Audit all MCP servers declared in a specific JSON configuration file.
 */
export async function auditConfigFile(
  filePath: string,
  options: AuditOptions = {},
): Promise<AuditTargetResult[]> {
  const raw = readFileSync(filePath, "utf8");
  const servers = parseMcpConfig(raw, filePath);
  return Promise.all(servers.map((s) => auditServerEntry(s, options)));
}

/**
 * Discover and audit MCP servers across standard local client configuration files.
 */
export async function auditLocalConfigs(
  options: AuditOptions = {},
): Promise<{ configPaths: string[]; results: AuditTargetResult[] }> {
  const configPaths = discoverConfigPaths();
  const nested = await Promise.all(
    configPaths.map((p) => auditConfigFile(p, options)),
  );
  return {
    configPaths,
    results: nested.flat(),
  };
}
