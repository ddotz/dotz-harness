#!/usr/bin/env bun
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { declineBootstrap, undoDeclineBootstrap } from "../../../agent/harness/gate/bootstrap.ts";
import { gateFilePath } from "../../../agent/harness/gate/gate-file.ts";
import { type BasePoint, type Check, type CheckKind, listMistakes, type MistakeSource, openMistake, resolveMistake } from "../../../agent/harness/gate/mistakes.ts";
import { runShell } from "../../../agent/harness/gate/runs.ts";
import { baseRef } from "../../../agent/harness/gate/snapshot.ts";
import { hasRuleKit } from "../../../agent/harness/gate/stages.ts";
import { AST_GREP } from "../../../agent/harness/gate/types.ts";
import { machineRules } from "../../../agent/harness/guard/machine-rules.ts";
import { HARNESS_ROOT, PLUGIN_DATA, PLUGIN_ROOT, PRINCIPLES_DIR, initHarnessEnv } from "./lib/paths.ts";
import { loadConversationState, saveConversationState } from "./lib/state.ts";
import { ackCoreRules, syncPlugin } from "./sync.ts";

initHarnessEnv();

function flag(args: string[], name: string): string | undefined {
	const idx = args.indexOf(name);
	return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "doctor") {
		const repo = rest[0] ? resolve(rest[0]) : undefined;
		const principles = existsSync(PRINCIPLES_DIR) ? readdirSync(PRINCIPLES_DIR).filter((f) => f.endsWith(".md")).length : 0;
		const report = {
			pluginRoot: PLUGIN_ROOT,
			pluginData: PLUGIN_DATA,
			harnessRoot: HARNESS_ROOT,
			harnessRootExists: existsSync(HARNESS_ROOT),
			astGrep: AST_GREP,
			astGrepExists: existsSync(AST_GREP),
			machineRules: machineRules(),
			bundledPrinciples: principles,
			...(repo
				? {
						repo,
						hasGateFile: existsSync(gateFilePath(repo)),
						hasRuleKit: hasRuleKit(repo),
					}
				: {}),
		};
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	if (cmd === "waive") {
		const convId = flag(rest, "--conversation");
		const reason = flag(rest, "--reason") || "user-waived";
		if (!convId) {
			console.error("usage: gate-ctl.ts waive --conversation <id> [--reason <text>]");
			process.exit(1);
		}
		const state = loadConversationState(convId);
		state.waiver = { reason, at: Date.now() };
		saveConversationState(state);
		console.log(`Waived next Stop done-gate for conversation ${convId} (${reason}).`);
		return;
	}

	if (cmd === "decline") {
		const repo = rest.find((a) => !a.startsWith("-"));
		const undo = rest.includes("--undo");
		if (!repo) {
			console.error("usage: gate-ctl.ts decline <repo-path> [--undo]");
			process.exit(1);
		}
		const abs = resolve(repo);
		if (undo) {
			const removed = await undoDeclineBootstrap(abs);
			console.log(removed ? `Removed bootstrap decline for ${abs}.` : `${abs} was not declined.`);
		} else {
			await declineBootstrap(abs);
			console.log(`Declined bootstrap gate check for ${abs}.`);
		}
		return;
	}

	if (cmd === "mistake") {
		const sub = rest[0];
		const convId = flag(rest, "--conversation");
		if (!convId) {
			console.error("usage: gate-ctl.ts mistake <list|open|resolve> --conversation <id> ...");
			process.exit(1);
		}
		if (sub === "list") {
			console.log(JSON.stringify(listMistakes(convId), null, 2));
			return;
		}
		if (sub === "open") {
			const text = flag(rest, "--text");
			const source = (flag(rest, "--source") || "user") as MistakeSource;
			const repeat = rest.includes("--repeat");
			if (!text) {
				console.error("usage: gate-ctl.ts mistake open --conversation <id> --text <finding> [--source user|agent] [--repeat]");
				process.exit(1);
			}
			const created = openMistake(convId, { source, text, ...(repeat ? { repeat: true } : {}) });
			console.log(JSON.stringify(created, null, 2));
			return;
		}
		if (sub === "resolve") {
			const id = flag(rest, "--id");
			const kind = (flag(rest, "--kind") || "none") as CheckKind;
			const cause = flag(rest, "--cause") || flag(rest, "--reason") || "resolved";
			const reason = flag(rest, "--reason") || cause;
			const path = flag(rest, "--path") || flag(rest, "--file");
			const command = flag(rest, "--command");
			const coveredPath = flag(rest, "--covered-path");
			const coveredCommand = flag(rest, "--covered-command");
			if (!id) {
				console.error("usage: gate-ctl.ts mistake resolve --conversation <id> --id <id> --kind <type|lint|test|property|none> --cause <text> [--reason <text>] [--path <path> --command <cmd>]");
				process.exit(1);
			}
			const covered = coveredPath && coveredCommand ? { path: coveredPath, command: coveredCommand } : undefined;
			const check: Check = kind === "none" ? { kind: "none", reason, ...(covered ? { covered } : {}) } : { kind, path: path ?? "", command: command ?? "" };
			const state = loadConversationState(convId);
			const bases: BasePoint[] = Object.entries(state.baselines).map(([repo, baseline]) => ({ repo, base: baseRef(baseline.snapshot) }));
			const changedFiles = Object.entries(state.baselines).flatMap(([repo, baseline]) => baseline.toolEdited.map((rel) => join(repo, rel)));
			const result = await resolveMistake(convId, id, { cause, check }, { changedFiles: async () => changedFiles, bases: async () => bases, run: runShell });
			console.log(JSON.stringify(result, null, 2));
			if (!result.ok) process.exit(1);
			return;
		}
	}

	if (cmd === "sync") {
		const force = rest.includes("--force");
		const result = syncPlugin({ force });
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	if (cmd === "ack-core") {
		const state = ackCoreRules();
		console.log(JSON.stringify(state, null, 2));
		return;
	}

	console.error("usage: gate-ctl.ts <doctor|waive|decline|mistake|sync|ack-core>");
	process.exit(1);
}

await main();
