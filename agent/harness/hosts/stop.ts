import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { acceptedGateFiles, acceptedTextAt, driftedGateFiles } from "../gate/accepted-gate.ts";
import { askFindings } from "../gate/ask.ts";
import { MAX_REFUSALS } from "../gate/decision.ts";
import { gateFilePath, matchesAny, readGateFile } from "../gate/gate-file.ts";
import { inDotz } from "../gate/host.ts";
import { formatFindings } from "../gate/escape.ts";
import { leftoverFindings, leftoverRefusal } from "../gate/leftover.ts";
import { readPassed, recordPass } from "../gate/log.ts";
import { reportFindings } from "../gate/report.ts";
import type { Script } from "../gate/report.ts";
import { failureState, failureText, startRun, waitFor } from "../gate/runs.ts";
import { baseRef, changedFiles, committedFiles, fingerprint, takeSnapshot } from "../gate/snapshot.ts";
import { mistakeStage, realStages, runStages } from "../gate/stages.ts";
import { message } from "../gate/util.ts";
import { baselineTextAt } from "./session.ts";
import type { HostGateState } from "./session.ts";

const CHECK_WAIT_MS = 45_000;
const SAME_FINDINGS_REFUSALS = 1;

export type StopVerdict = { kind: "allow"; notice?: string } | { kind: "refuse"; reason: string };

export interface StopJudgment {
	state: HostGateState;
	conversationId: string;
	turnKey: string;
	reply: string | undefined;
	userScript: Script | undefined;
	askRefusal: (lines: string[]) => string;
	signal: AbortSignal;
}

function refuse(state: HostGateState, reason: string): StopVerdict {
	state.stopState.refusals += 1;
	return { kind: "refuse", reason };
}

interface Problem {
	text: string;
	key: string;
}

const sameText = (text: string): Problem => ({ text, key: text });

async function codeProblemsOf(state: HostGateState, signal: AbortSignal): Promise<{ problems: Problem[]; classes: string[]; notes: string[]; anyFilesChanged: boolean }> {
	const problems: Problem[] = [];
	const notes: string[] = [];
	const classes: string[] = [];
	const guided = new Set(state.stopState.guided);
	let anyFilesChanged = false;
	for (const [repo, baseline] of Object.entries(state.baselines)) {
		if (!existsSync(repo)) continue;
		const sessionOwned = new Set([...baseline.toolEdited, ...baseline.bashWrote]);
		if (sessionOwned.size === 0) continue;
		const now = await takeSnapshot(repo, signal);
		const committed = await committedFiles(repo, baseline.snapshot.head, now.head, signal);
		const touched = changedFiles(baseline.snapshot, now, committed).filter(f => sessionOwned.has(f));
		const agreeing = acceptedGateFiles(repo);
		const toolWritten = baseline.toolEdited.filter(f => !touched.includes(f) && existsSync(join(repo, f)));
		const drifted = driftedGateFiles(repo).filter(f => sessionOwned.has(f));
		const files = [...new Set([...touched, ...toolWritten].filter(f => !agreeing.has(f)).concat(drifted))].sort();
		if (files.length === 0) continue;
		anyFilesChanged = true;

		const run = await runStages(
			realStages,
			{
				repo,
				base: baseRef(baseline.snapshot),
				files,
				baseText: baselineTextAt(baseline),
				toolEdited: new Set(baseline.toolEdited),
				acceptedText: acceptedTextAt(repo),
			},
			signal,
		);
		notes.push(...run.errors.map(error => `done-gate: ${error}`));
		const stageFindings = [...run.escape, ...run.rules, ...run.defaults];
		if (stageFindings.length > 0) {
			problems.push({ text: `in ${repo}:\n${formatFindings(stageFindings, { guided })}`, key: `in ${repo}:\n${formatFindings(stageFindings)}` });
			classes.push(...stageFindings.map(f => f.class));
		}

		if (!existsSync(gateFilePath(repo))) continue;
		try {
			const passed = readPassed(repo);
			const pending = readGateFile(repo).checks.flatMap(check => {
				if (!files.some(file => matchesAny(check.paths, file))) return [];
				const print = fingerprint(now.tree, now.dirty, check.paths);
				const cached = passed[check.name];
				return cached?.fingerprint === print && cached.command === check.command ? [] : [{ check, print }];
			});
			const runs = await Promise.all(
				pending.map(async ({ check, print }) => {
					const active = startRun(repo, check.command, check.timeoutSec, check.name);
					const startedAt = Date.now();
					const done = await waitFor(active, CHECK_WAIT_MS, signal);
					if (!done) active.cancel();
					return { check, print, done, waited: Math.round((Date.now() - startedAt) / 1000) };
				}),
			);
			for (const { check, print, done, waited } of runs) {
				if (!done) {
					notes.push(`done-gate: check "${check.name}" in ${repo} was still running after ${waited} s, not judged; run \`${check.command}\` from the repo root as the whole command, with no pipe and not in the background, to record its pass.`);
				} else if (done.timedOut || done.code !== 0 || done.spawnError) {
					problems.push({ text: `[checks:failed] ${failureText(repo, check, done)}`, key: `checks:failed:${repo}:${check.name}:${failureState(done)}` });
				} else {
					recordPass(repo, check.name, { fingerprint: print, command: check.command });
				}
			}
		} catch (error) {
			problems.push(sameText(`[checks:config] ${message(error)}`));
		}
	}
	return { problems, classes, notes, anyFilesChanged };
}

function lastSourceWriteOf(state: HostGateState): number {
	let last = 0;
	for (const files of Object.values(state.sourceWrites)) {
		for (const at of Object.values(files)) last = Math.max(last, at);
	}
	return last;
}

function replyProblemsOf(input: StopJudgment, checkLeftovers: boolean): string[] {
	const { reply } = input;
	if (!reply || inDotz()) return [];
	const problems: string[] = [];
	for (const f of reportFindings({ reply, user: input.userScript, blocked: false })) problems.push(`[${f.stage}:${f.class}] ${f.message}`);
	const asks = askFindings(reply);
	if (asks.length > 0) problems.push(`[ask:question] ${input.askRefusal(asks.map(f => f.message))}`);
	if (checkLeftovers) {
		const leftovers = leftoverFindings(reply);
		if (leftovers.length > 0) problems.push(`[leftover:unfixed] ${leftoverRefusal(leftovers)}`);
	}
	return problems;
}

export async function judgeStop(input: StopJudgment): Promise<StopVerdict> {
	const { state, signal } = input;
	if (inDotz() && !process.env.DOTZ_LANE) return { kind: "allow" };

	if (state.waiver) {
		state.waiver = undefined;
		return { kind: "allow" };
	}

	if (state.stopState.turnKey !== input.turnKey) {
		state.stopState = { turnKey: input.turnKey, replyRefused: false, floorRefused: false, codeRefusalCount: state.stopState.codeRefusalCount, lastCodeSig: state.stopState.lastCodeSig, refusals: 0 };
	}

	const { problems: codeProblems, classes, notes, anyFilesChanged } = await codeProblemsOf(state, signal);
	const allow = (notice?: string): StopVerdict => {
		const lines = notice === undefined ? notes : [...notes, notice];
		return lines.length > 0 ? { kind: "allow", notice: lines.join("\n") } : { kind: "allow" };
	};
	const mistakes = mistakeStage(realStages, input.conversationId);
	for (const f of mistakes.findings) {
		codeProblems.push(sameText(`[mistakes:${f.class}] ${f.message}`));
	}
	if (mistakes.error !== undefined) notes.push(`done-gate: ${mistakes.error}`);

	const lastSourceWrite = lastSourceWriteOf(state);
	if (codeProblems.length === 0 && lastSourceWrite > 0 && state.lastEvidenceCall <= lastSourceWrite && !state.stopState.floorRefused) {
		state.stopState.floorRefused = true;
		return refuse(state, "done-gate: source files were edited in this run, but no verification command ran after the last edit. Run the relevant test/typecheck/build command to verify your change, then write the final report.");
	}

	if (codeProblems.length > 0) {
		const sig = createHash("sha256").update(codeProblems.map(problem => problem.key).join("\n")).digest("hex").slice(0, 16);
		if (state.stopState.lastCodeSig === sig) {
			state.stopState.codeRefusalCount += 1;
		} else {
			state.stopState.lastCodeSig = sig;
			state.stopState.codeRefusalCount = 1;
		}
		const unresolved = codeProblems.map(problem => `- ${problem.text}`).join("\n");
		if (state.stopState.codeRefusalCount > SAME_FINDINGS_REFUSALS) {
			return allow(`done-gate: these findings were already refused and did not change; letting the session finish with them:\n${unresolved}`);
		}
		if (state.stopState.refusals >= MAX_REFUSALS) {
			return allow(`done-gate: this turn was refused ${MAX_REFUSALS} times; letting the session finish with the unresolved findings:\n${unresolved}`);
		}
		state.stopState.guided = [...new Set([...(state.stopState.guided ?? []), ...classes])];
		return refuse(state, `done-gate refused stop due to unresolved code/check findings:\n${unresolved}\nFix these findings, verify, and then write the final report.`);
	}

	if (state.stopState.replyRefused) return allow();
	const replyProblems = replyProblemsOf(input, anyFilesChanged || lastSourceWrite > 0);
	if (replyProblems.length === 0) return allow();
	state.stopState.replyRefused = true;
	return refuse(state, replyProblems.join("\n\n"));
}
