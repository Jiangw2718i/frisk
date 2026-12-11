#!/usr/bin/env node
import {
  type AuditOptions,
  type AuditTargetResult,
  auditConfigFile,
  auditLocalConfigs,
  auditPackage,
} from "./audit/index.js";
import { Client } from "./client.js";
import type { ScreenRequest } from "./types.js";

const HELP_TEXT = `frisk-screen - Pre-transaction and MCP supply-chain risk screening

Usage:
  frisk-screen audit [package[@version]] [options]
  frisk-screen screen <counterparty> [options]

Audit commands:
  frisk-screen audit                     Discover and audit local MCP configs
  frisk-screen audit <pkg[@version]>     Audit an npm MCP package before installing
  frisk-screen audit --config <path>     Audit a specific MCP config JSON file

Audit options:
  --config <path>        Path to an MCP JSON configuration file
  --offline              Skip npm registry and OSV network lookups
  --min-age <days>       Minimum release age in days (default: 14)
  --max-packages <n>     Max packages to traverse per server (default: 300)
  --json                 Emit machine-readable JSON output

Screen options:
  --endpoint <url>       Seller endpoint URL
  --amount <number>      Payment amount
  --asset <symbol>       Asset symbol (e.g. USDC)
  --max-per-call <n>     Policy cap for a single call
  --observed-pay-to <a>  Observed payTo address returned by the endpoint
  --api-key <key>        Hosted API key (or set FRISK_API_KEY)
  --json                 Emit machine-readable JSON output

Exit codes:
  0  No blocked targets
  1  One or more targets returned verdict "block"
  2  Invalid arguments or runtime error
`;

function formatBadge(verdict: AuditTargetResult["verdict"]): string {
  if (verdict === "allow") return "[ALLOW] ";
  if (verdict === "review") return "[REVIEW]";
  return "[BLOCK] ";
}

function printAuditResults(
  results: AuditTargetResult[],
  configPaths?: string[],
): void {
  if (configPaths !== undefined) {
    if (configPaths.length === 0) {
      console.log("No local MCP configuration files found.");
      console.log(
        "Tip: pass a file with --config <path> or a package name: frisk-screen audit <pkg>",
      );
      return;
    }
    console.log(`Scanned ${configPaths.length} MCP config file(s):`);
    for (const p of configPaths) {
      console.log(`  - ${p}`);
    }
    console.log("");
  }

  if (results.length === 0) {
    console.log("No MCP servers found to audit.");
    return;
  }

  for (const r of results) {
    const pkgSummary = r.npm
      ? ` (${r.npm.packageName}@${r.npm.resolvedVersion}, ${r.npm.totalPackages}${r.npm.truncated ? "+" : ""} pkg${r.npm.totalPackages === 1 ? "" : "s"}, ${r.npm.installScriptPackages.length} install script${r.npm.installScriptPackages.length === 1 ? "" : "s"}, ${r.advisories.length} OSV)`
      : "";
    console.log(
      `${formatBadge(r.verdict)} ${r.target}  score=${r.trustScore}${pkgSummary}`,
    );
    if (r.server?.source) {
      console.log(`         source: ${r.server.source}`);
    }
    for (const reason of r.reasons) {
      console.log(`         - ${reason}`);
    }
  }

  const blocked = results.filter((r) => r.verdict === "block").length;
  const review = results.filter((r) => r.verdict === "review").length;
  const allowed = results.filter((r) => r.verdict === "allow").length;
  console.log("");
  console.log(`Summary: ${allowed} allow, ${review} review, ${blocked} block`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

async function runAudit(args: string[]): Promise<number> {
  const jsonMode = args.includes("--json");
  const offline = args.includes("--offline");
  const configPath = getFlagValue(args, "--config");
  const minAgeRaw = getFlagValue(args, "--min-age");
  const maxPkgRaw = getFlagValue(args, "--max-packages");

  const options: AuditOptions = {
    offline,
    minAgeDays: minAgeRaw !== undefined ? Number(minAgeRaw) : undefined,
    maxPackages: maxPkgRaw !== undefined ? Number(maxPkgRaw) : undefined,
  };

  if (options.minAgeDays !== undefined && Number.isNaN(options.minAgeDays)) {
    console.error("Error: --min-age must be a number");
    return 2;
  }
  if (options.maxPackages !== undefined && Number.isNaN(options.maxPackages)) {
    console.error("Error: --max-packages must be a number");
    return 2;
  }

  // Extract first positional argument (skipping flags and their values).
  const flagsWithValues = new Set(["--config", "--min-age", "--max-packages"]);
  let positional: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (flagsWithValues.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    positional = token;
    break;
  }

  let results: AuditTargetResult[];
  let configPaths: string[] | undefined;

  if (configPath) {
    configPaths = [configPath];
    results = await auditConfigFile(configPath, options);
  } else if (positional) {
    results = [await auditPackage(positional, options)];
  } else {
    const local = await auditLocalConfigs(options);
    configPaths = local.configPaths;
    results = local.results;
  }

  if (jsonMode) {
    console.log(JSON.stringify({ configPaths, results }, null, 2));
  } else {
    printAuditResults(results, configPaths);
  }

  return results.some((r) => r.verdict === "block") ? 1 : 0;
}

async function runScreen(args: string[]): Promise<number> {
  const jsonMode = args.includes("--json");
  const endpoint = getFlagValue(args, "--endpoint");
  const amountRaw = getFlagValue(args, "--amount");
  const asset = getFlagValue(args, "--asset");
  const maxPerCallRaw = getFlagValue(args, "--max-per-call");
  const observedPayTo = getFlagValue(args, "--observed-pay-to");
  const apiKey = getFlagValue(args, "--api-key") ?? process.env.FRISK_API_KEY;

  const flagsWithValues = new Set([
    "--endpoint",
    "--amount",
    "--asset",
    "--max-per-call",
    "--observed-pay-to",
    "--api-key",
  ]);
  let counterparty: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (flagsWithValues.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    counterparty = token;
    break;
  }

  if (!counterparty) {
    console.error("Error: missing <counterparty> argument.\n");
    console.error(HELP_TEXT);
    return 2;
  }

  const req: ScreenRequest = {
    counterparty,
    endpoint,
    amount: amountRaw !== undefined ? Number(amountRaw) : undefined,
    asset,
    observedPayTo,
    policy:
      maxPerCallRaw !== undefined
        ? { maxPerCall: Number(maxPerCallRaw) }
        : undefined,
  };

  const client = new Client({ apiKey });
  const result = await client.screen(counterparty, req);

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `${formatBadge(result.verdict)} ${counterparty}  score=${result.trustScore} (${result.source}, confidence=${result.confidence})`,
    );
    for (const reason of result.reasons) {
      console.log(`         - ${reason}`);
    }
  }

  return result.verdict === "block" ? 1 : 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  try {
    let code: number;
    if (cmd === "audit") {
      code = await runAudit(argv.slice(1));
    } else if (cmd === "screen") {
      code = await runScreen(argv.slice(1));
    } else {
      console.error(`Unknown command: ${cmd}\n`);
      console.error(HELP_TEXT);
      code = 2;
    }
    process.exit(code);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    process.exit(2);
  }
}

void main();
