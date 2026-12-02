import { homedir } from "node:os";
import { checkAgyWorkerCall } from "./lib/briefs-agy.ts";
import { logHookError, type PreToolUseInput, runHook } from "./lib/io.ts";
import { loadConversationState, saveConversationState } from "./lib/state.ts";
import { classifyTool, commandOf, targetPathOf, toOmpToolCall } from "./lib/tool-map.ts";
import { inDotz } from "../../../agent/harness/gate/host.ts";
import { deletionProblem } from "../../../agent/harness/guard/deletion.ts";
import { externalAction } from "../../../agent/harness/guard/eval-scan.ts";
import { evidenceWriteProblem } from "../../../agent/harness/guard/evidence-writes.ts";
import { failureStreak, pollingProblem } from "../../../agent/harness/guard/loops.ts";
import { machineRuleProblem } from "../../../agent/harness/guard/machine-rules.ts";
import { openMistakeProblem } from "../../../agent/harness/guard/open-mistakes.ts";
import { detectCycle, REPEAT_ESCALATION_ATTEMPTS, REPEAT_HISTORY, REPEAT_WINDOW_MS, type RepeatCall, repeatArgsDigest, repeatBlockReason, repeatStopReason, requiredLaps } from "../../../agent/harness/guard/repeat.ts";
import { capturePreEdit, ensureBaseline, findGitRoot, probeShell } from "../../../agent/harness/hosts/session.ts";

interface PreToolDecision {
	decision: "allow" | "deny" | "ask" | "force_ask";
	reason?: string;
	overwrite?: Record<string, unknown>;
}

const asksAreAutoAccepted = inDotz;

function isSleepLoop(command: string): boolean {
	return /\b(?:while|until|for)\b[\s\S]*\bsleep\b/.test(command);
}

await runHook<PreToolUseInput, PreToolDecision>("PreToolUse", { decision: "allow" }, async (input) => {
	const toolName = input.toolCall?.name ?? "";
	const args = input.toolCall?.args ?? {};
	const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
	const convId = input.conversationId || "default";
	const kind = classifyTool(toolName);
	const omp = toOmpToolCall(toolName, args);

	// 1. Verify manifest.json tampering guard (file tools + shell)
	const evidenceDeny = evidenceWriteProblem(omp.tool, omp.input);
	if (evidenceDeny) return { decision: "deny", reason: evidenceDeny };

	// 2. Shell-specific guards
	if (kind === "shell") {
		const cmd = commandOf(args) ?? "";
		if (cmd) {
			const deletionDeny = deletionProblem(cmd, cwd, homedir());
			if (deletionDeny) return { decision: "deny", reason: deletionDeny };

			const machineDeny = machineRuleProblem(cmd);
			if (machineDeny) return { decision: "deny", reason: machineDeny };

			if (isSleepLoop(cmd)) {
				const pollDeny = pollingProblem(cmd, 1);
				if (pollDeny) return { decision: "deny", reason: pollDeny };
			}

			// Block git push / gh pr publish while session has unresolved repeated mistakes
			const ext = externalAction(cmd, 0, new Map(), true);
			if (ext) {
				const mistakeDeny = openMistakeProblem(convId, ext);
				if (mistakeDeny) return { decision: "deny", reason: mistakeDeny };
			}
		}
	}

	// 4. Worker brief validation & footer injection (invoke_subagent / swarm.add)
	let overwrite: Record<string, unknown> | undefined;
	if (kind === "subagent" || kind === "swarm") {
		const verdict = checkAgyWorkerCall(toolName, args, cwd);
		if (verdict.deny) return { decision: "deny", reason: verdict.deny };
		overwrite = verdict.overwrite;
	}

	// 5. Stateful guards (failure streak, repeat loop, pre-edit baseline capture)
	const state = loadConversationState(convId);
	let stateDirty = false;

	if (kind === "shell") {
		const cmd = commandOf(args) ?? "";
		if (cmd && state.failures.history.length > 0 && !state.failures.blocked) {
			const streak = failureStreak(state.failures.history, cmd);
			if (streak.block) {
				state.failures.blocked = true;
				saveConversationState(state);
				return { decision: "deny", reason: `harness-foundation: ${streak.block}` };
			}
		}
	}

	// Capture pre-shell snapshots across baselined repos so PostToolUse attributes only files this shell call wrote
	if (kind === "shell") {
		const callId = String(input.toolCall?.id ?? "");
		if (callId) {
			const signal = AbortSignal.timeout(6_000);
			const repo = await findGitRoot(cwd, signal);
			if (repo) await ensureBaseline(state, repo, signal);
			const failures = await probeShell(state, callId, signal);
			if (failures.length > 0) logHookError("PreToolUse shell probe", failures.join("; "));
			stateDirty = true;
		}
	}

	// Capture pre-edit baseline before edit_file / write_file modifies disk
	if (kind === "edit" || kind === "write") {
		const absPath = targetPathOf(args, cwd);
		if (absPath) {
			const signal = AbortSignal.timeout(4_000);
			const repo = await findGitRoot(absPath, signal);
			if (repo) {
				const baseline = await ensureBaseline(state, repo, signal);
				capturePreEdit(baseline, repo, absPath);
				stateDirty = true;
			}
		}
	}

	// Repeat cycle detector
	const digest = repeatArgsDigest(toolName, args);
	if (digest) {
		const now = Date.now();
		if (now - state.repeat.seen > REPEAT_WINDOW_MS) {
			state.repeat = { calls: [], blocked: 0, seen: now };
		}
		state.repeat.seen = now;
		const cand: RepeatCall = { tool: toolName, args: digest, result: "", id: String(input.toolCall?.id ?? "") };
		const tentative = [...state.repeat.calls, cand];
		const cycle = detectCycle(tentative);
		let engaged = state.repeat.engaged;
		if (cycle && cycle[1] >= requiredLaps(cycle[0])) {
			const [period, laps] = cycle;
			const elements = tentative.slice(-period);
			const sig = elements.map((c) => `${c.tool}\0${c.args}`).sort().join("\n");
			if (engaged?.sig !== sig) state.repeat.blocked = 0;
			engaged = state.repeat.engaged = {
				sig,
				elements,
				ran: period * laps - 1,
				compared: tentative.slice(-period * laps, -1).every((c) => Boolean(c.result)),
			};
		} else if (!engaged?.elements.some((c) => c.tool === toolName && c.args === digest)) {
			state.repeat.calls = tentative.slice(-REPEAT_HISTORY);
			state.repeat.engaged = undefined;
			state.repeat.blocked = 0;
			engaged = undefined;
		}
		stateDirty = true;

		if (engaged) {
			const ignored = state.repeat.blocked++;
			saveConversationState(state);
			if (ignored < REPEAT_ESCALATION_ATTEMPTS || asksAreAutoAccepted()) {
				return { decision: "deny", reason: repeatBlockReason(engaged) };
			}
			return { decision: "force_ask", reason: repeatStopReason(engaged, ignored) };
		}
	}

	if (stateDirty) saveConversationState(state);
	return overwrite ? { decision: "allow", overwrite } : { decision: "allow" };
});
