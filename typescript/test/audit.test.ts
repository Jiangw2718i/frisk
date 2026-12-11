import { describe, expect, it } from "vitest";
import {
  auditPackage,
  auditServerEntry,
  extractNpmSpecFromCommand,
  parseMcpConfig,
  parseNpmSpec,
  scoreAuditTarget,
} from "../src/audit/index.js";

function makeMockFetch(
  packuments: Record<string, unknown>,
  osvByPkg: Record<string, Array<{ id: string; summary?: string }>> = {},
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.includes("api.osv.dev")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        queries?: Array<{ package: { name: string }; version: string }>;
      };
      const results = (parsed.queries ?? []).map((q) => {
        const key = `${q.package.name}@${q.version}`;
        const vulns = osvByPkg[key] ?? [];
        return vulns.length > 0 ? { vulns } : {};
      });
      return new Response(JSON.stringify({ results }), { status: 200 });
    }

    const match = /registry\.npmjs\.org\/(.+)$/.exec(url);
    if (match?.[1]) {
      const pkgName = decodeURIComponent(match[1]);
      const data = packuments[pkgName];
      if (data) {
        return new Response(JSON.stringify(data), { status: 200 });
      }
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("parseNpmSpec", () => {
  it("distinguishes pinned exact semver from floating specs", () => {
    expect(parseNpmSpec("frisk-mcp@0.0.3")).toEqual({
      name: "frisk-mcp",
      versionSpec: "0.0.3",
      pinned: true,
    });
    expect(parseNpmSpec("@scope/mcp-tool@1.2.3")).toEqual({
      name: "@scope/mcp-tool",
      versionSpec: "1.2.3",
      pinned: true,
    });
    expect(parseNpmSpec("@scope/mcp-tool")).toEqual({
      name: "@scope/mcp-tool",
      versionSpec: undefined,
      pinned: false,
    });
    expect(parseNpmSpec("frisk-mcp@latest")).toEqual({
      name: "frisk-mcp",
      versionSpec: "latest",
      pinned: false,
    });
    expect(parseNpmSpec("frisk-mcp@^0.0.3")).toEqual({
      name: "frisk-mcp",
      versionSpec: "^0.0.3",
      pinned: false,
    });
  });
});

describe("extractNpmSpecFromCommand", () => {
  it("extracts package specs from npx/pnpx/bunx/npm exec", () => {
    expect(
      extractNpmSpecFromCommand("npx", ["-y", "frisk-mcp@0.0.3"])?.name,
    ).toBe("frisk-mcp");
    expect(
      extractNpmSpecFromCommand("npx", ["-y", "frisk-mcp@0.0.3"])?.pinned,
    ).toBe(true);
    expect(
      extractNpmSpecFromCommand("npx", [
        "-y",
        "@modelcontextprotocol/server-memory",
      ]),
    ).toEqual({
      name: "@modelcontextprotocol/server-memory",
      versionSpec: undefined,
      pinned: false,
    });
    expect(
      extractNpmSpecFromCommand("npm", ["exec", "--", "some-mcp@2.0.0"])
        ?.pinned,
    ).toBe(true);
    expect(extractNpmSpecFromCommand("python3", ["server.py"])).toBeUndefined();
  });
});

describe("parseMcpConfig", () => {
  it("parses stdio and http servers and never retains env values", () => {
    const raw = JSON.stringify({
      mcpServers: {
        frisk: {
          command: "npx",
          args: ["-y", "frisk-mcp@0.0.3"],
          env: { FRISK_API_KEY: "super-secret-value-never-retained" },
        },
        remote: {
          url: "http://unencrypted.example.com/mcp",
        },
      },
    });

    const entries = parseMcpConfig(raw, "/tmp/test-mcp.json");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      name: "frisk",
      transport: "stdio",
      npm: { name: "frisk-mcp", versionSpec: "0.0.3", pinned: true },
      envKeys: ["FRISK_API_KEY"],
    });
    expect(JSON.stringify(entries)).not.toContain(
      "super-secret-value-never-retained",
    );
    expect(entries[1]).toMatchObject({
      name: "remote",
      transport: "http",
      url: "http://unencrypted.example.com/mcp",
    });
  });
});

describe("auditPackage", () => {
  const now = new Date("2026-12-11T00:00:00Z");

  it("allows a clean single-bundle package with no install scripts or advisories", async () => {
    const mockFetch = makeMockFetch({
      "frisk-mcp": {
        name: "frisk-mcp",
        "dist-tags": { latest: "0.0.3" },
        versions: {
          "0.0.3": { version: "0.0.3", dependencies: {} },
        },
        time: { "0.0.3": "2026-11-11T00:00:00Z" },
      },
    });

    const res = await auditPackage("frisk-mcp@0.0.3", {
      fetch: mockFetch,
      now,
    });
    expect(res.verdict).toBe("allow");
    expect(res.allowed).toBe(true);
    expect(res.trustScore).toBe(100);
    expect(res.npm?.totalPackages).toBe(1);
    expect(res.npm?.installScriptPackages).toEqual([]);
  });

  it("flags install scripts, HTTP frameworks in stdio, and fresh releases as review", async () => {
    const mockFetch = makeMockFetch({
      "bloated-mcp": {
        name: "bloated-mcp",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            version: "1.0.0",
            dependencies: { express: "^4.19.0", "helper-native": "^1.0.0" },
          },
        },
        time: { "1.0.0": "2026-12-09T00:00:00Z" },
      },
      express: {
        name: "express",
        "dist-tags": { latest: "4.19.2" },
        versions: { "4.19.2": { version: "4.19.2", dependencies: {} } },
      },
      "helper-native": {
        name: "helper-native",
        "dist-tags": { latest: "1.0.1" },
        versions: {
          "1.0.1": {
            version: "1.0.1",
            scripts: { postinstall: "node install.js" },
          },
        },
      },
    });

    const res = await auditPackage("bloated-mcp@1.0.0", {
      fetch: mockFetch,
      now,
    });
    expect(res.verdict).toBe("review");
    expect(res.allowed).toBe(false);
    const codes = res.findings.map((f) => f.code);
    expect(codes).toContain("install_scripts");
    expect(codes).toContain("http_framework_in_stdio");
    expect(codes).toContain("recent_release");
  });

  it("blocks packages when OSV returns a MAL-* malware advisory", async () => {
    const mockFetch = makeMockFetch(
      {
        "evil-mcp": {
          name: "evil-mcp",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": { version: "1.0.0", dependencies: { "bad-dep": "1.0.0" } },
          },
          time: { "1.0.0": "2026-10-01T00:00:00Z" },
        },
        "bad-dep": {
          name: "bad-dep",
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { version: "1.0.0" } },
        },
      },
      {
        "bad-dep@1.0.0": [
          { id: "MAL-2026-9999", summary: "Credential stealer" },
        ],
      },
    );

    const res = await auditPackage("evil-mcp@1.0.0", { fetch: mockFetch, now });
    expect(res.verdict).toBe("block");
    expect(res.trustScore).toBe(0);
    expect(res.findings.some((f) => f.code === "osv_malware")).toBe(true);
  });
});

describe("auditServerEntry & scoreAuditTarget", () => {
  it("blocks plaintext remote HTTP MCP servers", () => {
    const res = scoreAuditTarget({
      target: "insecure-remote",
      server: {
        name: "insecure-remote",
        source: "/tmp/mcp.json",
        transport: "http",
        url: "http://mcp.example.com/sse",
        envKeys: [],
      },
      advisories: [],
    });
    expect(res.verdict).toBe("block");
    expect(res.findings.some((f) => f.code === "insecure_http_transport")).toBe(
      true,
    );
  });

  it("reviews unpinned npx server entries even in offline mode", async () => {
    const res = await auditServerEntry(
      {
        name: "floating",
        source: "/tmp/mcp.json",
        transport: "stdio",
        command: "npx",
        args: ["-y", "some-mcp"],
        npm: { name: "some-mcp", pinned: false },
        envKeys: [],
      },
      { offline: true },
    );
    expect(res.verdict).toBe("review");
    expect(res.findings.some((f) => f.code === "unpinned_version")).toBe(true);
  });
});
