/**
 * Daily Pulse Runner — combines live Uniswap V3 oracle check + Keeper scan + Traction Telemetry.
 * Run anytime: node scripts/daily-pulse.mjs
 */
import { execFileSync } from "node:child_process";

const root = "c:\\Users\\naiff\\OneDrive\\المستندات\\انتغرافيتي\\agentqubit-v2";
const run = (script) => {
  console.log(`\n>>> ${script}`);
  execFileSync(process.execPath, [script], { cwd: root, stdio: "inherit" });
};

run("scripts/sync-live-oracle.mjs");
run("examples/autonomous-keeper-bot.mjs");
run("scripts/telemetry-report.mjs");
