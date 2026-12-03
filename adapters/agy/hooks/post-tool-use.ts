import { createHash } from "node:crypto";
import { logHookError, type PostToolUseInput, runHook } from "./lib/io.ts";
import { addSkillRead, loadConversationState, queueFeedback, saveConversationState } from "./lib/state.ts";
import { classifyTool, commandOf, extractSkillReads, isNonEvidenceAgyTool, targetPathOf, toOmpToolCall } from "./lib/tool-map.ts";
import { acceptedTextAt } from "../../../agent/harness/gate/accepted-gate.ts";
import { inDotz } from "../../../agent/harness/gate/host.ts";
import { isSourceFile } from "../../../agent/harness/gate/session.ts";
import { baseRef } from "../../../agent/harness/gate/snapshot.ts";
import { realStages, runStages } from "../../../agent/harness/gate/stages.ts";
import { FAILURE_HISTORY, FAILURE_NO_NEXT } from "../../../agent/harness/guard/failures.ts";
import { failureStreak } from "../../../agent/harness/guard/loops.ts";
import { repeatArgsDigest } from "../../../agent/harness/guard/repeat.ts";
import { baselineTextAt, ensureBaseline, findGitRoot, recordShellWrites, recordToolCall, repoRelativePath } from "../../../agent/harness/hosts/session.ts";

const ULW_SOURCE_FILES = 3;
const NON_EVIDENCE_CALL = { tool: "read", input: {} };
const NON_WRITING_SUBAGENTS = new Set(["browser", "image-generator", "research", "comment-sicko", "deep-reviewer"]);

const ULW_NUDGE =
	"done-gate: this session hands source writes to a worker or edits more than three source files, and has not read the `ulw` skill. The router (rules/routines.md) reads `ulw` and the playbook it picks first for HEAVY work: an auth, security, schema, concurrency or external-integration fact, an audit, an unattended or multi-step run, or the keyword `ulw`. Read them now before going on.";

function isWritingWorkerDelegation(kind: string, args: Record<string, unknown>): boolean {
	if (kind === "subagent") {
		const typeName = String(args.TypeName ?? args.typeName ?? "").toLowerCase();
		return typeName.length > 0 && !NON_WRITING_SUBAGENTS.has(typeName);
	}
	if (kind === "swarm") {
		const workspace = String(args.workspace ?? "inherit");
		return args.action === "add" && (workspace === "share" || workspace === "branch");
	}
	return false;
}

function editedSourceCount(sourceWrites: Record<string, Record<string, number>>): number {
	let count = 0;
	for (const files of Object.values(sourceWrites)) count += Object.keys(files).length;
	return count;
}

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
				queueFeedback(state, `harness-foundation: ${streak.notice}`);
			}
		}
	}

	if (!hasError && !state.nudgedUlw && !inDotz() && !state.skillsRead.includes("ulw") && isWritingWorkerDelegation(kind, args)) {
		state.nudgedUlw = true;
		queueFeedback(state, ULW_NUDGE);
	}
	if (editedSource) {
		const { repo, rel } = editedSource;
		const baseline = state.baselines[repo];
		if (isSourceFile(rel) && !state.nudgedUlw && !inDotz() && !state.skillsRead.includes("ulw") && editedSourceCount(state.sourceWrites) > ULW_SOURCE_FILES) {
			state.nudgedUlw = true;
			queueFeedback(state, ULW_NUDGE);
		}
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
