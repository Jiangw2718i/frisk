import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServerEntry, ParsedNpmSpec } from "./types.js";

const EXACT_SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const NPX_RUNNERS = new Set(["npx", "pnpx", "bunx"]);

/**
 * Parse an npm package specifier like `@scope/pkg@1.2.3`, `pkg@latest`, or `pkg`.
 * Returns `pinned: true` only for an exact semver version.
 */
export function parseNpmSpec(raw: string): ParsedNpmSpec | undefined {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.startsWith(".") ||
    trimmed.startsWith("/")
  ) {
    return undefined;
  }

  let name = trimmed;
  let versionSpec: string | undefined;

  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) return undefined;
    const atIdx = trimmed.indexOf("@", slashIdx + 1);
    if (atIdx !== -1) {
      name = trimmed.slice(0, atIdx);
      versionSpec = trimmed.slice(atIdx + 1) || undefined;
    }
  } else {
    const atIdx = trimmed.indexOf("@");
    if (atIdx !== -1) {
      name = trimmed.slice(0, atIdx);
      versionSpec = trimmed.slice(atIdx + 1) || undefined;
    }
  }

  if (
    !name ||
    !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(name)
  ) {
    return undefined;
  }

  const pinned = versionSpec !== undefined && EXACT_SEMVER_RE.test(versionSpec);
  return { name, versionSpec, pinned };
}

/**
 * Extract an npm package specifier from a stdio MCP server command + args
 * (e.g. `npx -y @scope/mcp-server@1.0.0`, `npm exec -- foo`).
 */
export function extractNpmSpecFromCommand(
  command: string,
  args: string[],
): ParsedNpmSpec | undefined {
  const baseCmd = command.split(/[\\/]/).pop()?.toLowerCase() ?? "";

  if (NPX_RUNNERS.has(baseCmd)) {
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (arg === "--") continue;
      if (arg === "-p" || arg === "--package") {
        // The next token is the package specifier itself.
        const idx = args.indexOf(arg);
        const pkgArg = args[idx + 1];
        if (pkgArg) return parseNpmSpec(pkgArg);
        return undefined;
      }
      if (arg.startsWith("--package=")) {
        return parseNpmSpec(arg.slice("--package=".length));
      }
      if (arg === "-c" || arg === "--call" || arg === "--registry") {
        skipNext = true;
        continue;
      }
      if (arg.startsWith("-")) continue;
      return parseNpmSpec(arg);
    }
    return undefined;
  }

  if (baseCmd === "npm" && args[0] === "exec") {
    return extractNpmSpecFromCommand("npx", args.slice(1));
  }

  if (baseCmd === "pnpm" && args[0] === "dlx") {
    return extractNpmSpecFromCommand("npx", args.slice(1));
  }

  return undefined;
}

/**
 * Candidate MCP configuration paths for common desktop and editor clients.
 * Only existing files are returned.
 */
export function discoverConfigPaths(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  cwd: string = process.cwd(),
): string[] {
  const candidates: string[] = [];

  if (platform === "darwin") {
    candidates.push(
      join(
        home,
        "Library",
        "Application Support",
        "Claude",
        "claude_desktop_config.json",
      ),
    );
  } else if (platform === "win32") {
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    candidates.push(join(appData, "Claude", "claude_desktop_config.json"));
  } else {
    candidates.push(
      join(home, ".config", "Claude", "claude_desktop_config.json"),
    );
  }

  candidates.push(
    join(home, ".claude.json"),
    join(home, ".cursor", "mcp.json"),
    join(home, ".codeium", "windsurf", "mcp_config.json"),
    join(cwd, ".mcp.json"),
    join(cwd, ".cursor", "mcp.json"),
  );

  const seen = new Set<string>();
  const found: string[] = [];
  for (const p of candidates) {
    if (!seen.has(p) && existsSync(p)) {
      seen.add(p);
      found.push(p);
    }
  }
  return found;
}

interface RawServerRecord {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  serverUrl?: unknown;
  env?: unknown;
}

/**
 * Parse a JSON MCP config file into normalized server entries.
 * Never reads or retains environment variable values — only key names.
 */
export function parseMcpConfig(
  rawJson: string,
  source: string,
): McpServerEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== "object") return [];
  const root = parsed as Record<string, unknown>;
  const serverMap =
    (root.mcpServers && typeof root.mcpServers === "object"
      ? (root.mcpServers as Record<string, unknown>)
      : undefined) ??
    (root.servers && typeof root.servers === "object"
      ? (root.servers as Record<string, unknown>)
      : undefined);

  if (!serverMap) return [];

  const entries: McpServerEntry[] = [];
  for (const [name, value] of Object.entries(serverMap)) {
    if (!value || typeof value !== "object") continue;
    const rec = value as RawServerRecord;

    const envKeys =
      rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)
        ? Object.keys(rec.env as Record<string, unknown>)
        : [];

    const url =
      typeof rec.url === "string"
        ? rec.url
        : typeof rec.serverUrl === "string"
          ? rec.serverUrl
          : undefined;

    if (url && typeof rec.command !== "string") {
      entries.push({
        name,
        source,
        transport: "http",
        url,
        envKeys,
      });
      continue;
    }

    if (typeof rec.command === "string") {
      const args = Array.isArray(rec.args)
        ? rec.args.filter((a): a is string => typeof a === "string")
        : [];
      const npm = extractNpmSpecFromCommand(rec.command, args);
      entries.push({
        name,
        source,
        transport: "stdio",
        command: rec.command,
        args,
        npm,
        envKeys,
      });
    }
  }

  return entries;
}
