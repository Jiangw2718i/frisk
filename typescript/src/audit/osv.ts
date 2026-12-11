import type { AuditOptions, OsvAdvisory, ResolvedPackage } from "./types.js";

export const DEFAULT_OSV_BATCH_URL = "https://api.osv.dev/v1/querybatch";

interface OsvBatchResponse {
  results?: Array<{
    vulns?: Array<{
      id: string;
      summary?: string;
    }>;
  }>;
}

/**
 * Batch-query OSV for known malware (MAL-*) and vulnerabilities across a resolved
 * npm dependency tree. Fails open (returns empty list) if OSV is unreachable.
 */
export async function queryOsvBatch(
  packages: ResolvedPackage[],
  options: AuditOptions = {},
): Promise<OsvAdvisory[]> {
  if (options.offline || packages.length === 0) return [];

  const fetchFn = options.fetch ?? globalThis.fetch;
  const osvUrl = options.osvUrl ?? DEFAULT_OSV_BATCH_URL;
  const advisories: OsvAdvisory[] = [];
  const seen = new Set<string>();

  const CHUNK_SIZE = 100;
  for (let i = 0; i < packages.length; i += CHUNK_SIZE) {
    const chunk = packages.slice(i, i + CHUNK_SIZE);
    const body = {
      queries: chunk.map((pkg) => ({
        package: { name: pkg.name, ecosystem: "npm" },
        version: pkg.version,
      })),
    };

    try {
      const res = await fetchFn(osvUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) continue;

      const data = (await res.json()) as OsvBatchResponse;
      const results = data.results ?? [];
      for (let j = 0; j < results.length; j++) {
        const pkg = chunk[j];
        const vulns = results[j]?.vulns ?? [];
        if (!pkg) continue;

        for (const vuln of vulns) {
          const dedupKey = `${vuln.id}:${pkg.name}@${pkg.version}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          advisories.push({
            id: vuln.id,
            packageName: pkg.name,
            version: pkg.version,
            isMalware: vuln.id.startsWith("MAL-"),
            summary: vuln.summary,
          });
        }
      }
    } catch {
      // Best-effort: do not fail the audit if OSV is unreachable.
    }
  }

  return advisories;
}
