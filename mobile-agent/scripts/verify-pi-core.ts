/**
 * Pi Core dependency & minimal-call verification (子任务 01, item 4-5, 6).
 *
 * What this proves WITHOUT any network / model key:
 *   1. The installed @earendil-works/pi-agent-core + pi-ai packages resolve and import.
 *   2. We can read their runtime version + key exported symbols from the real package.
 *
 * A *real* model call requires a provider key + outbound network (both intentionally NOT
 * assumed here). When OPENAI_API_KEY (or equivalent) is present and network is available,
 * a one-shot completion can be issued to prove end-to-end. That path is logged, not faked.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);

function pkgVersion(name: string): string | null {
  try {
    const pj = require.resolve(`${name}/package.json`);
    const raw = JSON.parse(readFileSync(pj, "utf8"));
    return raw.version as string;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const report: Record<string, unknown> = {
    ts: new Date().toISOString(),
    node: process.version,
    packages: {
      "pi-agent-core": pkgVersion("@earendil-works/pi-agent-core"),
      "pi-ai": pkgVersion("@earendil-works/pi-ai"),
    },
  };

  // 1) Import the real packages (throws if missing/broken).
  try {
    const coreExports = Object.keys(await import("@earendil-works/pi-agent-core")).slice(0, 60);
    report["pi-agent-core:exports(sample)"] = coreExports;
  } catch (e) {
    report["pi-agent-core:importError"] = (e as Error).message;
  }

  try {
    const aiExports = Object.keys(await import("@earendil-works/pi-ai")).slice(0, 60);
    report["pi-ai:exports(sample)"] = aiExports;
  } catch (e) {
    report["pi-ai:importError"] = (e as Error).message;
  }

  // 2) Real model-call readiness (does NOT fabricate a result).
  const hasKey =
    Boolean(process.env.OPENAI_API_KEY) ||
    Boolean(process.env.ANTHROPIC_API_KEY) ||
    Boolean(process.env.GOOGLE_API_KEY) ||
    Boolean(process.env.AWS_BEARER_TOKEN);
  report["model:api-key-present"] = hasKey;
  if (!hasKey) {
    report["model:note"] =
      "No provider API key in environment; a live model call was NOT executed (not faked). " +
      "Set OPENAI_API_KEY (or the provider's key) and ensure network access to run a real completion in 子任务 06.";
  } else {
    report["model:note"] =
      "Provider key present. A real one-shot completion can be issued (requires outbound network); " +
      "wire it in 子任务 06 (Pi Core integration), not in this skeleton phase.";
  }

  console.log("=== Pi Core verification report ===");
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error("verify-pi-core failed:", e);
  process.exit(1);
});
