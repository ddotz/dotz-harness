import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentHome, isHostCopy } from "../../agent/harness/agent-home.ts";

// Read at import: done-gate.ts later defaults HARNESS_AGENT_HOME itself, which would make every run look like a host's copy.
const HOOKS_DIR = isHostCopy() ? join(agentHome(), "claude-hooks") : join(homedir(), ".claude/hooks");

export const STATE_DIR = join(HOOKS_DIR, "state");

export function log(row: Record<string, unknown>): void {
  const dir = join(HOOKS_DIR, "logs");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "autonomy.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n");
}

/** Written by bash-outcome.ts, read by bash-guard.ts for the failure streak. */
export const historyFile = (session: string) => join(STATE_DIR, `bash-${session.replace(/[^\w-]/g, "_") || "unknown"}.jsonl`);
