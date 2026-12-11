import type {
  AuditOptions,
  NpmAuditData,
  ParsedNpmSpec,
  ResolvedPackage,
} from "./types.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/**
 * Common HTTP server frameworks that are unnecessary inside a local stdio MCP server.
 */
export const HTTP_FRAMEWORK_PACKAGES = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "@hono/node-server",
  "restify",
  "polka",
  "@nestjs/core",
  "@hapi/hapi",
  "hapi",
]);

const INSTALL_SCRIPT_KEYS = ["preinstall", "install", "postinstall"] as const;

interface PackumentVersion {
  version: string;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

interface Packument {
  name?: string;
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, PackumentVersion>;
  time?: Record<string, string>;
}

interface SemverTuple {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

function parseSemver(v: string): SemverTuple | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] !== undefined,
  };
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease !== b.prerelease) return a.prerelease ? -1 : 1;
  return 0;
}

function satisfiesSimpleRange(version: string, range: string): boolean {
  const v = parseSemver(version);
  if (!v) return false;
  const trimmed = range.trim();
  if (!trimmed || trimmed === "*" || trimmed === "latest" || trimmed === "x") {
    return !v.prerelease;
  }

  // Handle OR branches (`^1.0.0 || ^2.0.0`)
  if (trimmed.includes("||")) {
    return trimmed
      .split("||")
      .some((part) => satisfiesSimpleRange(version, part));
  }

  // Exact match
  if (trimmed === version) return true;

  // Caret range `^x.y.z`
  if (trimmed.startsWith("^")) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (v.prerelease && !base.prerelease) return false;
    if (compareSemver(v, base) < 0) return false;
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }

  // Tilde range `~x.y.z`
  if (trimmed.startsWith("~")) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (v.prerelease && !base.prerelease) return false;
    return (
      v.major === base.major &&
      v.minor === base.minor &&
      compareSemver(v, base) >= 0
    );
  }

  // Greater-than-or-equal `>=x.y.z`
  if (trimmed.startsWith(">=")) {
    const base = parseSemver(trimmed.slice(2));
    if (!base) return false;
    if (v.prerelease && !base.prerelease) return false;
    return compareSemver(v, base) >= 0;
  }

  // Major.minor wildcard like `1.x` or `1`
  const partial = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(x|\*))?$/i.exec(trimmed);
  if (partial) {
    if (v.prerelease) return false;
    if (v.major !== Number(partial[1])) return false;
    if (partial[2] && partial[2] !== "x" && partial[2] !== "*") {
      return v.minor === Number(partial[2]);
    }
    return true;
  }

  return false;
}

/**
 * Pick the highest matching version from an npm packument for a given version spec.
 */
export function resolveVersionFromPackument(
  packument: Packument,
  versionSpec?: string,
): PackumentVersion | undefined {
  const versions = packument.versions ?? {};
  const distTags = packument["dist-tags"] ?? {};
  const spec = versionSpec?.trim();

  if (!spec || spec === "latest") {
    const latest = distTags.latest;
    if (latest && versions[latest]) return versions[latest];
  }

  if (spec && distTags[spec] && versions[distTags[spec]]) {
    return versions[distTags[spec]];
  }

  if (spec && versions[spec]) {
    return versions[spec];
  }

  const candidates: Array<{ key: string; parsed: SemverTuple }> = [];
  for (const key of Object.keys(versions)) {
    if (!spec || satisfiesSimpleRange(key, spec)) {
      const parsed = parseSemver(key);
      if (parsed) candidates.push({ key, parsed });
    }
  }

  if (candidates.length === 0) {
    const fallback = distTags.latest;
    return fallback ? versions[fallback] : undefined;
  }

  candidates.sort((a, b) => compareSemver(b.parsed, a.parsed));
  const best = candidates[0];
  return best ? versions[best.key] : undefined;
}

function hasInstallScript(scripts?: Record<string, string>): boolean {
  if (!scripts) return false;
  return INSTALL_SCRIPT_KEYS.some((key) => {
    const val = scripts[key];
    return typeof val === "string" && val.trim().length > 0;
  });
}

/**
 * Resolve an npm package's transitive dependency tree using only registry metadata
 * (no `npm install`, no scripts executed).
 */
export async function inspectNpmPackage(
  spec: ParsedNpmSpec,
  options: AuditOptions = {},
): Promise<NpmAuditData> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const registryUrl = (options.registryUrl ?? DEFAULT_NPM_REGISTRY).replace(
    /\/+$/,
    "",
  );
  const maxDepth = options.maxDepth ?? 12;
  const maxPackages = options.maxPackages ?? 300;
  const now = options.now ?? new Date();

  const packumentCache = new Map<string, Promise<Packument | undefined>>();

  function getPackument(pkgName: string): Promise<Packument | undefined> {
    const cached = packumentCache.get(pkgName);
    if (cached) return cached;

    const encoded = encodeURIComponent(pkgName).replace("%40", "@");
    const promise = (async () => {
      try {
        const res = await fetchFn(`${registryUrl}/${encoded}`, {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return undefined;
        return (await res.json()) as Packument;
      } catch {
        return undefined;
      }
    })();

    packumentCache.set(pkgName, promise);
    return promise;
  }

  const rootPackument = await getPackument(spec.name);
  if (!rootPackument) {
    throw new Error(`Could not fetch npm metadata for ${spec.name}`);
  }

  const rootVer = resolveVersionFromPackument(rootPackument, spec.versionSpec);
  if (!rootVer) {
    throw new Error(
      `Could not resolve version ${spec.versionSpec ?? "latest"} for ${spec.name}`,
    );
  }

  const publishedAt = rootPackument.time?.[rootVer.version];
  let ageDays: number | undefined;
  if (publishedAt) {
    const ts = Date.parse(publishedAt);
    if (!Number.isNaN(ts)) {
      ageDays = Math.max(
        0,
        Math.floor((now.getTime() - ts) / (1000 * 60 * 60 * 24)),
      );
    }
  }

  const visited = new Map<string, ResolvedPackage>();
  const installScriptSet = new Set<string>();
  const httpFrameworkSet = new Set<string>();
  let truncated = false;

  interface QueueItem {
    name: string;
    verObj: PackumentVersion;
    depth: number;
  }

  const rootId = `${spec.name}@${rootVer.version}`;
  visited.set(rootId, { name: spec.name, version: rootVer.version });
  if (hasInstallScript(rootVer.scripts)) installScriptSet.add(rootId);
  if (HTTP_FRAMEWORK_PACKAGES.has(spec.name)) httpFrameworkSet.add(spec.name);

  let frontier: QueueItem[] = [{ name: spec.name, verObj: rootVer, depth: 0 }];

  while (frontier.length > 0 && !truncated) {
    const nextDeps: Array<{ name: string; range: string; depth: number }> = [];
    for (const item of frontier) {
      if (item.depth >= maxDepth) continue;
      const deps = item.verObj.dependencies ?? {};
      for (const [depName, depRange] of Object.entries(deps)) {
        nextDeps.push({
          name: depName,
          range: depRange,
          depth: item.depth + 1,
        });
      }
    }

    if (nextDeps.length === 0) break;

    const nextFrontier: QueueItem[] = [];
    // Process in small batches to avoid flooding the registry.
    const BATCH_SIZE = 16;
    for (let i = 0; i < nextDeps.length; i += BATCH_SIZE) {
      if (visited.size >= maxPackages) {
        truncated = true;
        break;
      }
      const batch = nextDeps.slice(i, i + BATCH_SIZE);
      const resolvedBatch = await Promise.all(
        batch.map(async (dep) => {
          const pack = await getPackument(dep.name);
          if (!pack) return undefined;
          const ver = resolveVersionFromPackument(pack, dep.range);
          if (!ver) return undefined;
          return { name: dep.name, verObj: ver, depth: dep.depth };
        }),
      );

      for (const entry of resolvedBatch) {
        if (!entry) continue;
        const id = `${entry.name}@${entry.verObj.version}`;
        if (visited.has(id)) continue;
        if (visited.size >= maxPackages) {
          truncated = true;
          break;
        }
        visited.set(id, { name: entry.name, version: entry.verObj.version });
        if (hasInstallScript(entry.verObj.scripts)) installScriptSet.add(id);
        if (HTTP_FRAMEWORK_PACKAGES.has(entry.name))
          httpFrameworkSet.add(entry.name);
        nextFrontier.push(entry);
      }
    }

    frontier = nextFrontier;
  }

  return {
    packageName: spec.name,
    resolvedVersion: rootVer.version,
    publishedAt,
    ageDays,
    totalPackages: visited.size,
    installScriptPackages: [...installScriptSet].sort(),
    httpFrameworks: [...httpFrameworkSet].sort(),
    truncated,
    packages: [...visited.values()],
  };
}
