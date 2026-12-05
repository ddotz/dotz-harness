import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_REFUSALS } from "../gate/decision.ts";
import { openMistake } from "../gate/mistakes.ts";
import { capturePreEdit, emptyGateState, ensureBaseline, probeShell, recordShellWrites, recordToolCall } from "../hosts/session.ts";
import type { HostGateState } from "../hosts/session.ts";
import { judgeStop } from "../hosts/stop.ts";
import type { StopVerdict } from "../hosts/stop.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const CLEAN = "export function add(a: number, b: number): number {\n\treturn a + b;\n}\n";
const savedHome = process.env.HARNESS_AGENT_HOME;
const agentHome = mkdtempSync(join(tmpdir(), "hosts-stop-home-"));
const roots: string[] = [];

beforeAll(() => {
	process.env.HARNESS_AGENT_HOME = agentHome;
});
afterAll(() => {
	if (savedHome === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = savedHome;
	rmSync(agentHome, { recursive: true, force: true });
});
afterEach(() => {
	delete process.env.DONE_GATE_NO_COMMENTS;
	delete process.env.DONE_GATE_STRICT_FORMS;
	delete process.env.DONE_GATE_MISTAKES;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Session {
	repo: string;
	file: string;
	state: HostGateState;
}

async function startSession(gateFile?: object, preSession: Record<string, string> = {}): Promise<Session> {
	const root = mkdtempSync(join(tmpdir(), "hosts-stop-"));
	roots.push(root);
	const repo = realpathSync(root);
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env: GIT_ENV, stdio: "ignore" });
	git("init", "-q");
	const file = join(repo, "app.ts");
	writeFileSync(file, CLEAN);
	if (gateFile) {
		mkdirSync(join(repo, ".omp"));
		writeFileSync(join(repo, ".omp/gate.json"), JSON.stringify(gateFile));
	}
	git("add", "-A");
	git("commit", "-q", "-m", "init");
	for (const [name, text] of Object.entries(preSession)) writeFileSync(join(repo, name), text);
	const state = emptyGateState();
	const baseline = await ensureBaseline(state, repo, AbortSignal.timeout(20_000));
	capturePreEdit(baseline, repo, file);
	return { repo, file, state };
}

function addSuppressions(session: Session, count: number): void {
	writeFileSync(session.file, CLEAN + Array.from({ length: count }, (_, index) => `// @ts-ignore suppress ${index}\n`).join(""));
}

function addComments(session: Session, count: number): void {
	writeFileSync(session.file, CLEAN + Array.from({ length: count }, (_, index) => `// unfinished branch ${index}\n`).join(""));
}

function judge(session: Session, turnKey: string, reply?: string, signal = AbortSignal.timeout(20_000)): Promise<StopVerdict> {
	return judgeStop({
		state: session.state,
		conversationId: "hosts-stop-test",
		turnKey,
		reply,
		userScript: undefined,
		askRefusal: lines => lines.join("\n"),
		signal,
	});
}

function refusalReason(verdict: StopVerdict): string {
	if (verdict.kind !== "refuse") throw new Error(`expected a refusal, got ${JSON.stringify(verdict)}`);
	return verdict.reason;
}

function writeSource(session: Session): void {
	recordToolCall(session.state, { tool: "edit", input: { path: session.file } }, { repo: session.repo, rel: "app.ts" });
}

describe("opt-in style toggles vs always-on anti-cheat", () => {
	test("plain comments are allowed by default and refused when DONE_GATE_NO_COMMENTS=1; suppressions are always refused", async () => {
		const session = await startSession();
		addComments(session, 1);
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
		process.env.DONE_GATE_NO_COMMENTS = "1";
		const reason = refusalReason(await judge(session, "turn-2"));
		expect(reason).toContain("New comment refused");
		expect(reason).toContain("app.ts:4");
		delete process.env.DONE_GATE_NO_COMMENTS;
		addSuppressions(session, 1);
		const suppression = refusalReason(await judge(session, "turn-3"));
		expect(suppression).toContain("Suppression refused");
	});

	test("strict forms (any / swallowed errors) are allowed by default and refused when DONE_GATE_STRICT_FORMS=1", async () => {
		const session = await startSession();
		writeFileSync(session.file, "export function add(a: any, b: number): number {\n\treturn a + b;\n}\n");
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
		process.env.DONE_GATE_STRICT_FORMS = "1";
		const reason = refusalReason(await judge(session, "turn-2"));
		expect(reason).toContain("app.ts:1");
	});

	test("unresolved repeated mistakes do not block by default and block when DONE_GATE_MISTAKES=1", async () => {
		const session = await startSession();
		openMistake("hosts-stop-test", { source: "user", text: "repeated mistake", repeat: true });
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
		process.env.DONE_GATE_MISTAKES = "1";
		const reason = refusalReason(await judge(session, "turn-2"));
		expect(reason).toContain("[mistakes:unresolved]");
	});
});

describe("a suppression added after the baseline", () => {
	test("is refused with an escape finding that names its file and line", async () => {
		const session = await startSession();
		addSuppressions(session, 1);
		const reason = refusalReason(await judge(session, "turn-1"));
		expect(reason).toContain("Suppression refused");
		expect(reason).toContain("app.ts:4");
		expect(session.state.stopState.refusals).toBe(1);
	});

	test("is refused once; the same findings at the next stop are allowed with a notice that names them", async () => {
		const session = await startSession();
		addSuppressions(session, 1);
		expect((await judge(session, "turn-1")).kind).toBe("refuse");
		const verdict = await judge(session, "turn-1");
		if (verdict.kind !== "allow") throw new Error(`expected allow for an unchanged finding, got ${JSON.stringify(verdict)}`);
		expect(verdict.notice).toContain("app.ts:4");
		expect(verdict.notice).toContain("already refused");
		addSuppressions(session, 2);
		expect((await judge(session, "turn-1")).kind).toBe("refuse");
	});

	test("a finding that changes every time stops being refused after MAX_REFUSALS refusals in the turn", async () => {
		const session = await startSession();
		for (let attempt = 1; attempt <= MAX_REFUSALS; attempt++) {
			addSuppressions(session, attempt);
			expect((await judge(session, "turn-1")).kind).toBe("refuse");
		}
		addSuppressions(session, MAX_REFUSALS + 1);
		const verdict = await judge(session, "turn-1");
		if (verdict.kind !== "allow") throw new Error(`expected allow after ${MAX_REFUSALS} refusals, got ${JSON.stringify(verdict)}`);
		expect(verdict.notice).toContain("app.ts:4");
		expect(verdict.notice).toContain(String(MAX_REFUSALS));
	});
});

describe("the self-verification floor", () => {
	test("a source write with no evidence call after it is refused once, then allowed", async () => {
		const session = await startSession();
		writeSource(session);
		expect(refusalReason(await judge(session, "turn-1"))).toContain("no verification command ran");
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
	});

	test("an evidence call after the last source write passes without a refusal", async () => {
		const session = await startSession();
		writeSource(session);
		recordToolCall(session.state, { tool: "bash", input: { command: "bun test" } });
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
		expect(session.state.stopState.refusals).toBe(0);
	});

	test("a source edit after the evidence call brings the floor back", async () => {
		const session = await startSession();
		writeSource(session);
		recordToolCall(session.state, { tool: "bash", input: { command: "bun test" } });
		writeSource(session);
		expect(refusalReason(await judge(session, "turn-1"))).toContain("no verification command ran");
	});
});

describe("a repeated code refusal", () => {
	test("gives a class's guidance on the first refusal of a turn and only its rows after that", async () => {
		const session = await startSession();
		addSuppressions(session, 1);
		const first = refusalReason(await judge(session, "turn-1"));
		addSuppressions(session, 2);
		const second = refusalReason(await judge(session, "turn-1"));
		expect(first).toContain("Suppression refused.");
		expect(second).not.toContain("Suppression refused.");
		expect(second).toContain("app.ts:5");
		expect(second.length).toBeLessThan(first.length);
		addSuppressions(session, 3);
		expect(refusalReason(await judge(session, "turn-2"))).toContain("Suppression refused.");
	});
});

describe("a waiver", () => {
	test("allows one stop that would be refused and is consumed", async () => {
		const session = await startSession();
		addSuppressions(session, 1);
		session.state.waiver = { reason: "user said so", at: Date.now() };
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
		expect(session.state.waiver).toBeUndefined();
		expect((await judge(session, "turn-1")).kind).toBe("refuse");
	});
});

describe("a new turn key", () => {
	test("keeps the findings refused last, so the same findings in the next turn are allowed with a notice", async () => {
		const session = await startSession();
		addSuppressions(session, 1);
		expect((await judge(session, "turn-1")).kind).toBe("refuse");
		const verdict = await judge(session, "turn-2");
		expect(verdict.kind === "allow" && verdict.notice).toContain("app.ts:4");
		expect(session.state.stopState).toMatchObject({ turnKey: "turn-2", refusals: 0 });
	});

	test("resets the once-per-turn floor refusal", async () => {
		const session = await startSession();
		writeSource(session);
		expect((await judge(session, "turn-1")).kind).toBe("refuse");
		expect((await judge(session, "turn-1")).kind).toBe("allow");
		expect((await judge(session, "turn-2")).kind).toBe("refuse");
	});

	test("keeps the counters while the turn key stays the same", async () => {
		const session = await startSession();
		writeSource(session);
		await judge(session, "turn-1");
		await judge(session, "turn-1");
		expect(session.state.stopState).toMatchObject({ turnKey: "turn-1", floorRefused: true, refusals: 1 });
	});
});

describe("which files a stop judges", () => {
	test("a file another process wrote is not judged; one a shell call of this session wrote is", async () => {
		const session = await startSession();
		writeFileSync(join(session.repo, "other.ts"), "// @ts-ignore written by another session\nexport const other = 1;\n");
		expect((await judge(session, "turn-1")).kind).toBe("allow");
		expect(await probeShell(session.state, "call-1", AbortSignal.timeout(20_000))).toEqual([]);
		writeFileSync(join(session.repo, "shell.ts"), "// @ts-ignore written by this session's shell call\nexport const shell = 1;\n");
		expect(await recordShellWrites(session.state, "call-1", AbortSignal.timeout(20_000))).toEqual([]);
		const reason = refusalReason(await judge(session, "turn-2"));
		expect(reason).toContain("shell.ts:1");
		expect(reason).not.toContain("other.ts");
	});

	test("files a shell call brought in by moving HEAD to an older commit are not judged; a commit the call made is", async () => {
		const session = await startSession();
		const git = (env: Record<string, string>, ...args: string[]) => execFileSync("git", ["-C", session.repo, ...args], { env: { ...GIT_ENV, ...env }, stdio: "ignore" });
		const past = { GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
		git({}, "checkout", "-q", "-b", "upstream");
		writeFileSync(join(session.repo, "pulled.ts"), "// @ts-ignore written upstream\nexport const pulled = 1;\n");
		git(past, "add", "-A");
		git(past, "commit", "-q", "-m", "upstream");
		git({}, "checkout", "-q", "-");
		expect(await probeShell(session.state, "pull", AbortSignal.timeout(20_000))).toEqual([]);
		git({}, "merge", "-q", "--ff-only", "upstream");
		expect(await recordShellWrites(session.state, "pull", AbortSignal.timeout(20_000))).toEqual([]);
		expect((await judge(session, "turn-1")).kind).toBe("allow");

		expect(await probeShell(session.state, "commit", AbortSignal.timeout(20_000))).toEqual([]);
		writeFileSync(join(session.repo, "made.ts"), "// @ts-ignore written by this session\nexport const made = 1;\n");
		git({}, "add", "-A");
		git({}, "commit", "-q", "-m", "made");
		expect(await recordShellWrites(session.state, "commit", AbortSignal.timeout(20_000))).toEqual([]);
		const reason = refusalReason(await judge(session, "turn-2"));
		expect(reason).toContain("made.ts:1");
		expect(reason).not.toContain("pulled.ts");
	});
});

describe("what a shell call did not write", () => {
	const OLD = "export const old = 1;\n";

	async function shellCall(session: Session, run: (git: (...args: string[]) => void) => void, env: Record<string, string> = {}): Promise<void> {
		expect(await probeShell(session.state, "call", AbortSignal.timeout(20_000))).toEqual([]);
		run((...args) => execFileSync("git", ["-C", session.repo, ...args], { env: { ...GIT_ENV, ...env }, stdio: "ignore" }));
		expect(await recordShellWrites(session.state, "call", AbortSignal.timeout(20_000))).toEqual([]);
	}

	function upstream(session: Session): void {
		const past = { ...GIT_ENV, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
		const git = (...args: string[]) => execFileSync("git", ["-C", session.repo, ...args], { env: past, stdio: "ignore" });
		git("checkout", "-q", "-b", "upstream");
		writeFileSync(join(session.repo, "pulled.ts"), "// @ts-ignore written upstream\nexport const pulled = 1;\n");
		git("add", "pulled.ts");
		git("commit", "-q", "-m", "upstream");
		git("checkout", "-q", "-");
	}

	test("a line an uncommitted file held before the session is not judged when a shell call commits it; a line the call added is", async () => {
		const session = await startSession(undefined, { "old.ts": `// @ts-ignore before the session\n${OLD}` });
		await shellCall(session, git => {
			writeFileSync(join(session.repo, "old.ts"), `// @ts-ignore before the session\n${OLD}// @ts-ignore from the shell call\n`);
			git("add", "-A");
			git("commit", "-q", "-m", "wip");
		});
		const reason = refusalReason(await judge(session, "turn-1"));
		expect(reason).toContain("old.ts:3");
		expect(reason).not.toContain("old.ts:1");
	});

	test("a file a shell call restores from a stash made before the call is not judged", async () => {
		const session = await startSession();
		const git = (...args: string[]) => execFileSync("git", ["-C", session.repo, ...args], { env: GIT_ENV, stdio: "ignore" });
		writeFileSync(join(session.repo, "old.ts"), OLD);
		git("add", "old.ts");
		git("commit", "-q", "-m", "old");
		writeFileSync(join(session.repo, "old.ts"), `// stashed before\n${OLD}`);
		git("stash", "-q");
		await shellCall(session, run => run("stash", "pop", "-q"));
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
	});

	test("files a merge brings in are not judged, though the merge commit is new", async () => {
		const session = await startSession();
		upstream(session);
		await shellCall(session, git => git("merge", "-q", "--no-ff", "-m", "merge", "upstream"));
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
	});

	test("files a rebase onto upstream brings in are not judged, though the rebased commit is new", async () => {
		const session = await startSession();
		upstream(session);
		writeFileSync(join(session.repo, "local.ts"), OLD);
		execFileSync("git", ["-C", session.repo, "add", "local.ts"], { env: GIT_ENV, stdio: "ignore" });
		execFileSync("git", ["-C", session.repo, "commit", "-q", "-m", "local"], { env: GIT_ENV, stdio: "ignore" });
		await shellCall(session, git => git("rebase", "-q", "upstream"));
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
	});
});

describe("a declared check run directly", () => {
	const CHECK = { checks: [{ name: "unit", command: "cd . && exit 1", paths: ["*.ts"], timeoutSec: 20 }] };

	async function editedSession(): Promise<Session> {
		const session = await startSession(CHECK);
		writeFileSync(session.file, CLEAN.replace("a + b", "b + a"));
		writeSource(session);
		recordToolCall(session.state, { tool: "bash", input: { command: "bun test" } });
		return session;
	}

	async function runShell(session: Session, command: string, during?: () => void): Promise<void> {
		expect(await probeShell(session.state, command, AbortSignal.timeout(20_000), join(session.repo, ".omp"))).toEqual([]);
		during?.();
		expect(await recordShellWrites(session.state, command, AbortSignal.timeout(20_000), command)).toEqual([]);
	}

	test("counts as its pass when the call exited 0 and ran exactly its command, from any directory", async () => {
		const session = await editedSession();
		await runShell(session, `cd ${session.repo} && exit 1`);
		expect(await judge(session, "turn-1")).toEqual({ kind: "allow" });
	});

	test("does not count with a pipe after it, or when the call changed the check's files", async () => {
		const session = await editedSession();
		await runShell(session, `cd ${session.repo} && exit 1 | tail -2`);
		await runShell(session, `cd ${session.repo} && exit 1`, () => writeFileSync(session.file, CLEAN));
		expect(refusalReason(await judge(session, "turn-1"))).toContain("[checks:failed]");
	});
});

describe("a stage that could not judge", () => {
	test("is named in the allow notice instead of passing silently", async () => {
		const session = await startSession();
		addComments(session, 1);
		process.env.DONE_GATE_STAGE_BUDGET_MS = "1";
		try {
			const verdict = await judge(session, "turn-1");
			if (verdict.kind !== "allow") throw new Error(`expected allow, got ${JSON.stringify(verdict)}`);
			expect(verdict.notice).toContain("the escape stage");
			expect(verdict.notice).toContain("not waited for");
		} finally {
			delete process.env.DONE_GATE_STAGE_BUDGET_MS;
		}
	});
});

describe("a declared check the stop stops waiting for", () => {
	test("is named in the allow notice as not judged instead of refusing the stop", async () => {
		const markers = mkdtempSync(join(tmpdir(), "hosts-stop-marker-"));
		roots.push(markers);
		const started = join(markers, "started");
		const session = await startSession({ checks: [{ name: "slow", command: `touch ${started}; sleep 30`, paths: ["*.ts"], timeoutSec: 60 }] });
		writeFileSync(session.file, CLEAN.replace("a + b", "b + a"));
		writeSource(session);
		recordToolCall(session.state, { tool: "bash", input: { command: "bun test" } });
		const stopWaiting = new AbortController();
		const verdict = judge(session, "turn-1", undefined, stopWaiting.signal);
		while (!existsSync(started)) await Bun.sleep(20);
		stopWaiting.abort();
		const allowed = await verdict;
		if (allowed.kind !== "allow") throw new Error(`expected allow, got ${JSON.stringify(allowed)}`);
		expect(allowed.notice).toContain('check "slow"');
		expect(allowed.notice).toContain("not judged");
		expect(session.state.stopState.refusals).toBe(0);
	});
});

describe("a declared check that keeps failing", () => {
	test("counts as the same finding though its output carries a different duration each run", async () => {
		const session = await startSession({ checks: [{ name: "unit", command: "printf 'Ran 3 tests in %s.%ss\\n' $RANDOM $RANDOM; exit 1", paths: ["*.ts"], timeoutSec: 20 }] });
		writeFileSync(session.file, CLEAN.replace("a + b", "b + a"));
		writeSource(session);
		recordToolCall(session.state, { tool: "bash", input: { command: "bun test" } });
		expect(refusalReason(await judge(session, "turn-1"))).toContain("[checks:failed]");
		const verdict = await judge(session, "turn-1");
		expect(verdict.kind).toBe("allow");
		expect(session.state.stopState.refusals).toBe(1);
	});
});

describe("a session dotz started", () => {
	const MARKS = ["DOTZ_RUNTIME", "DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_AGY_HOOK"];
	const CARD = "[ask]\n결정: 배포 · 지금 배포할까요?";
	const saved = new Map(MARKS.map(name => [name, process.env[name]]));
	const mark = (env: Record<string, string>) => {
		for (const name of MARKS) delete process.env[name];
		Object.assign(process.env, env);
	};
	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	test("outside dotz the same reply is refused for asking in its text", async () => {
		mark({});
		const session = await startSession();
		expect(refusalReason(await judge(session, "turn-1", CARD))).toContain("[ask:question]");
	});

	test("a lane on agy may end on dotz's ask card, and its code is still judged", async () => {
		mark({ DOTZ_LANE: "fix-1", DOTZ_AGY_HOOK: "1" });
		const session = await startSession();
		expect((await judge(session, "turn-1", CARD)).kind).toBe("allow");
		addSuppressions(session, 1);
		const reason = refusalReason(await judge(session, "turn-2", CARD));
		expect(reason).toContain("Suppression refused");
		expect(reason).not.toContain("[ask:question]");
	});

	test("an orchestrator or conversation session is not judged at all", async () => {
		mark({ DOTZ_ORCHESTRATOR: "1", DOTZ_AGY_HOOK: "1" });
		const session = await startSession();
		addSuppressions(session, 1);
		expect(await judge(session, "turn-1", CARD)).toEqual({ kind: "allow" });
	});
});
