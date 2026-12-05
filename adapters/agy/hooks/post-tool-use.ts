import { createHash } from "node:crypto";
import { logHookError, type PostToolUseInput, runHook } from "./lib/io.ts";
import { addSkillRead, loadConversationState, queueFeedback, saveConversationState } from "./lib/state.ts";
import { classifyTool, commandOf, extractSkillReads, isNonEvidenceAgyTool, targetPathOf, toOmpToolCall } from "./lib/tool-map.ts";
import { acceptedTextAt } from "../../../agent/harness/gate/accepted-gate.ts";
import { inDotz } from "../../../agent/harness/gate/host.ts";
import { baseRef } from "../../../agent/harness/gate/snapshot.ts";
import { realStages, runStages } from "../../../agent/harness/gate/stages.ts";
import { FAILURE_HISTORY, FAILURE_NO_NEXT } from "../../../agent/harness/guard/failures.ts";
import { failureStreak } from "../../../agent/harness/guard/loops.ts";
import { repeatArgsDigest } from "../../../agent/harness/guard/repeat.ts";
import { baselineTextAt, ensureBaseline, findGitRoot, recordShellWrites, recordToolCall, repoRelativePath } from "../../../agent/harness/hosts/session.ts";

const NON_EVIDENCE_CALL = { tool: "read", input: {} };

function parseExitCode(errorText: string | undefined): number {
	if (!errorText?.trim()) return 0;
	const match = /exit(?:\s+status|\s+code)?\s+(\d+)/i.exec(errorText);
	return match ? Number(match[1]) : 1;
}

function shouldSkipPost(input: PostToolUseInput): boolean {
	const toolName = input.toolCall?.name ?? "";
	if (!toolName) return true;
	const kind = classifyTool(toolName);
	if (kind === "shell" || kind === "edit" || kind === "write" || kind === "subagent" || kind === "swarm") return false;
	if (kind === "read") return inDotz() || extractSkillReads(toolName, input.toolCall?.args).length === 0;
	return kind === "search" || isNonEvidenceAgyTool(toolName);
}

await runHook<PostToolUseInput, Record<string, unknown>>("PostToolUse", {}, async (input) => {
	const toolName = input.toolCall?.name ?? "";
	const args = input.toolCall?.args ?? {};
	const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
	const convId = input.conversationId || "default";
	const kind = classifyTool(toolName);
	const omp = toOmpToolCall(toolName, args);
	const hasError = Boolean(input.error?.trim());
	const needsTexts = !inDotz() && (kind === "edit" || kind === "write") && !hasError;

	const state = loadConversationState(convId, needsTexts);
	let editedSource: { repo: string; rel: string } | undefined;
	if ((kind === "edit" || kind === "write") && !hasError) {
		const absPath = targetPathOf(args, cwd);
		const signal = AbortSignal.timeout(8_000);
		const repo = absPath ? await findGitRoot(absPath, signal) : undefined;
		const rel = repo && absPath ? repoRelativePath(repo, absPath) : undefined;
		if (repo && rel) {
			await ensureBaseline(state, repo, signal);
			editedSource = { repo, rel };
		}
	}
	recordToolCall(state, isNonEvidenceAgyTool(toolName) ? NON_EVIDENCE_CALL : omp, editedSource);

	// 1. Update repeat-guard result digest (use error/ok hash since PostToolUse does not include full tool stdout)
	const callId = String(input.toolCall?.id ?? "");
	const digest = repeatArgsDigest(toolName, args);
	const matched = [...state.repeat.calls].reverse().find((c) => (callId ? c.id === callId : !c.result && c.tool === toolName && c.args === digest));
	if (matched) {
		const sig = hasError ? `err:${input.error}` : "ok";
		matched.result = createHash("sha256").update(sig).digest("hex").slice(0, 16);
	}

	for (const skill of extractSkillReads(toolName, args)) {
		addSkillRead(state, skill);
	}

	if (kind === "shell") {
		const cmd = commandOf(args) ?? "";
		if (callId) {
			const passed = !hasError && cmd ? cmd : undefined;
			const failures = await recordShellWrites(state, callId, AbortSignal.timeout(4_000), passed);
			if (failures.length > 0) logHookError("PostToolUse shell writes", failures.join("; "));
		}
		if (cmd) {
			const exitCode = parseExitCode(input.error);
			const firstErrorLine = (input.error ?? "").split("\n").find((l) => l.trim().length > 0) ?? "";
			state.failures.history = [...state.failures.history, { command: cmd, exitCode, firstErrorLine }].slice(-FAILURE_HISTORY);
			const streak = failureStreak(state.failures.history, FAILURE_NO_NEXT);
			if (!streak.notice) {
				state.failures.blocked = false;
				state.failures.told = false;
			} else if (!state.failures.told) {
				state.failures.told = true;
				queueFeedback(state, `dotz-core: ${streak.notice}`);
			}
		}
	}

	if (editedSource) {
		const { repo, rel } = editedSource;
		const baseline = state.baselines[repo];
		if (!inDotz()) {
			const run = await runStages(
				realStages,
				{
					repo,
					base: baseRef(baseline.snapshot),
					files: [rel],
					baseText: baselineTextAt(baseline),
					toolEdited: new Set([rel]),
					acceptedText: acceptedTextAt(repo),
				},
				AbortSignal.timeout(8_000),
			);
			const findings = [...run.escape, ...run.rules, ...run.defaults];
			if (findings.length > 0) {
				const lines = findings.slice(0, 6).map((f) => `- [${f.stage}:${f.class}] ${f.message}`);
				if (findings.length > 6) lines.push(`- ... and ${findings.length - 6} more`);
				queueFeedback(state, `done-gate edit feedback on ${rel}:\n${lines.join("\n")}\nFix these before finishing.`);
			}
		}
	}

	saveConversationState(state, needsTexts);
	return {};
}, shouldSkipPost);
