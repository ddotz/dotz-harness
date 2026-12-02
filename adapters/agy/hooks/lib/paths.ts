import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const HARNESS_ROOT = resolve(import.meta.dir, "../../../../agent/harness");
export const PLUGIN_ROOT = process.env.PLUGIN_ROOT || resolve(dirname(Bun.main), "..");
export const PLUGIN_DATA = process.env.PLUGIN_DATA || join(homedir(), ".gemini", "antigravity", "plugin_data", "harness-foundation");
export const STATE_DIR = join(PLUGIN_DATA, "state");
export const PRINCIPLES_DIR = join(PLUGIN_ROOT, "skills", "principles", "references");

export function initHarnessEnv(): void {
	process.env.HARNESS_AGENT_HOME = PLUGIN_DATA;
	mkdirSync(STATE_DIR, { recursive: true });
	mkdirSync(join(PLUGIN_DATA, "harness", "logs"), { recursive: true });
}
