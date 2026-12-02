import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionRestart, markRelaunch, restoredFileOf } from "../restart/restart.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Tool = { name: string; execute(id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
type Sent = { kind: "custom" | "user"; attribution?: string; message: { customType?: string; content: string; display: boolean }; options: { triggerTurn?: boolean } };

const SESSION = "01a1cccc-0000-0000-0000-00000000cccc";
const OLD = "1111111";
const NEW = "2222222";
const schema = { optional: () => schema };
const zod = { object: () => schema, string: () => schema };

let state: string;
let harness: string;

class FakeComposer {
	draft = "";
	pressable = true;
	submitted: string[] = [];
	press(): boolean {
		if (!this.pressable) return false;
		this.submitted.push(this.draft);
		this.draft = "";
		return true;
	}
}

interface Process {
	start(): Promise<void>;
	stop(): Promise<void>;
	agentEnd(willContinue?: boolean, stopReason?: string): Promise<void>;
	call(params: unknown): Promise<{ text: string; isError: boolean }>;
	check(): void;
	composer(): FakeComposer;
	sent: Sent[];
	notices: string[];
	busy: { idle: boolean; pending: boolean; jobs: number; gate: number };
}

const deploy = (commit: string) => writeFileSync(join(harness, ".setup-version"), `${commit}\n`);

const SESSION_FILE = "/sessions/one.jsonl";

function omp(options: { mode?: string; kind?: string; restoredFile?: string; onDisk?: boolean } = {}): Process {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, Tool>();
	const sent: Sent[] = [];
	const notices: string[] = [];
	const busy = { idle: true, pending: false, jobs: 0, gate: 0 };
	const composer = new FakeComposer();
	const pi = {
		zod,
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		sendMessage: (message: Sent["message"] & { customType: string }, options: Sent["options"]) => sent.push({ kind: "custom", message, options }),
		sendUserMessage: (content: string, options?: { attribution?: string }) => sent.push({ kind: "user", attribution: options?.attribution, message: { content, display: true }, options: { triggerTurn: true } }),
	};
	const restart = createSessionRestart(pi as never, () => composer.press(), () => busy.gate, () => options.restoredFile);
	const ctx = {
		mode: options.mode ?? "tui",
		agent: { kind: options.kind ?? "main" },
		sessionManager: { getSessionId: () => SESSION, getSessionFile: () => SESSION_FILE, isSessionOnDisk: () => options.onDisk ?? true },
		isIdle: () => busy.idle,
		hasPendingMessages: () => busy.pending,
		getAsyncJobSnapshot: () => ({ running: Array.from({ length: busy.jobs }, (_, at) => ({ id: `bg_${at}` })) }),
		ui: {
			notify: (text: string) => notices.push(text),
			getEditorText: () => composer.draft,
			setEditorText: (text: string) => {
				composer.draft = text;
			},
			composer: (options.mode ?? "tui") === "tui" ? {} : undefined,
		},
	};
	const fire = async (event: string, payload: unknown = {}) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return {
		start: () => fire("session_start"),
		stop: () => fire("session_shutdown"),
		agentEnd: (willContinue = false, stopReason = "stop") => fire("agent_end", { willContinue, messages: [{ role: "assistant", stopReason }] }),
		call: async params => {
			const tool = tools.get("session_restart");
			if (!tool) throw new Error("no session_restart tool");
			const result = await tool.execute("call", params, undefined, undefined, ctx);
			return { text: result.content.map(part => part.text).join("\n"), isError: result.isError === true };
		},
		check: () => restart.check(),
		composer: () => composer,
		sent,
		notices,
		busy,
	};
}

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "restart-state-"));
	harness = mkdtempSync(join(tmpdir(), "restart-harness-"));
	process.env.HARNESS_RESTART_DIR = state;
	process.env.HARNESS_RESTART_WATCH = "0";
	process.env.DONE_GATE_HARNESS_DIR = harness;
	deploy(OLD);
});

afterEach(() => {
	delete process.env.HARNESS_RESTART_DIR;
	delete process.env.HARNESS_RESTART_WATCH;
	delete process.env.DONE_GATE_HARNESS_DIR;
	rmSync(state, { recursive: true, force: true });
	rmSync(harness, { recursive: true, force: true });
});

describe("session restart", () => {
	test("a restart the agent asks for runs once the run ends, and the resumed session is told to continue", async () => {
		const before = omp();
		await before.start();
		before.busy.idle = false;
		const called = await before.call({ reason: "load the new done gate" });
		expect(called.isError).toBe(false);
		before.check();
		expect(before.composer()?.submitted).toEqual([]);
		await before.agentEnd(true);
		before.check();
		expect(before.composer()?.submitted).toEqual([]);
		before.busy.idle = true;
		await before.agentEnd();
		before.check();
		expect(before.composer()?.submitted).toEqual(["/restart"]);

		const after = omp();
		await after.start();
		after.check();
		expect(after.sent).toHaveLength(1);
		expect(after.sent[0].options.triggerTurn).toBe(true);
		expect(after.sent[0].message.content).toContain("load the new done gate");
		expect(after.sent[0].message.content).toContain("Continue the task");
		expect(readdirSync(state)).toEqual([]);
	});

	test("a deploy restarts an idle session with an empty composer, not one that works or has a draft", async () => {
		const session = omp();
		await session.start();
		session.check();
		expect(session.composer()?.submitted).toEqual([]);
		deploy(NEW);
		session.busy.idle = false;
		session.check();
		expect(session.composer()?.submitted).toEqual([]);
		session.busy.idle = true;
		const composer = session.composer();
		if (composer === undefined) throw new Error("no composer");
		composer.draft = "half a sentence";
		session.check();
		expect(composer.submitted).toEqual([]);
		composer.draft = "";
		session.busy.pending = true;
		session.check();
		expect(composer.submitted).toEqual([]);
		session.busy.pending = false;
		session.check();
		expect(composer.submitted).toEqual(["/restart"]);

		const after = omp();
		await after.start();
		after.check();
		expect(after.sent).toHaveLength(1);
		expect(after.sent[0].options.triggerTurn).toBe(true);
		expect(after.sent[0].message.display).toBe(true);
		expect(after.sent[0].message.content).toContain(NEW);
		expect(after.sent[0].message.content).toContain("if everything is done, reply with one short line");
		after.check();
		expect(after.composer()?.submitted).toEqual([]);
	});

	test("a /restart the user typed resumes the restored session once, and a plain start or a switch does not", async () => {
		const typed = omp({ restoredFile: SESSION_FILE });
		await typed.start();
		typed.check();
		expect(typed.sent).toHaveLength(1);
		expect(typed.sent[0].options.triggerTurn).toBe(true);
		expect(typed.sent[0].message.content).toContain("continue it now");
		await typed.start();
		typed.check();
		expect(typed.sent).toHaveLength(1);

		const plain = omp();
		await plain.start();
		plain.check();
		const other = omp({ restoredFile: "/sessions/another.jsonl" });
		await other.start();
		other.check();
		expect([...plain.sent, ...other.sent]).toEqual([]);
	});

	test("restoredFileOf reads the session omp was relaunched to restore", () => {
		expect(restoredFileOf(["omp", "--restore", SESSION_FILE])).toBe(SESSION_FILE);
		expect(restoredFileOf(["omp", `--restore=${SESSION_FILE}`])).toBe(SESSION_FILE);
		expect(restoredFileOf(["omp", "--resume", SESSION_FILE])).toBeUndefined();
		expect(restoredFileOf(["omp", "--restore"])).toBeUndefined();
	});

	test("a deploy restart after a run the user stopped or that errored resumes without starting a turn", async () => {
		for (const stopReason of ["aborted", "error"]) {
			const session = omp();
			await session.start();
			await session.agentEnd(false, stopReason);
			deploy(NEW);
			session.check();
			expect(session.composer()?.submitted).toEqual(["/restart"]);
			const after = omp();
			await after.start();
			after.check();
			expect(after.sent).toHaveLength(1);
			expect(after.sent[0].options).toEqual({ triggerTurn: false });
			expect(after.sent[0].message.content).toContain("was stopped");
			deploy(OLD);
		}
	});

	test("markRelaunch counts only a re-exec of this same process, not an omp --restore opened from a shell", () => {
		const argv = ["omp", "--restore", SESSION_FILE];
		expect(markRelaunch(state, 4242, "Wed Nov 18 15:00:00 2026", argv)).toBeUndefined();
		expect(markRelaunch(state, 4242, "Wed Nov 18 15:00:00 2026", argv)).toBe(SESSION_FILE);
		expect(markRelaunch(state, 4242, "Wed Nov 18 16:00:00 2026", argv)).toBeUndefined();
		expect(markRelaunch(state, 5151, "Wed Nov 18 16:00:00 2026", argv)).toBeUndefined();
	});

	test("a session never saved to disk restarts after a deploy without leaving a request no process can read", async () => {
		const session = omp({ onDisk: false });
		await session.start();
		deploy(NEW);
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);
		expect(readdirSync(state)).toEqual([]);
	});

	test("a restart that did not happen is not tried again for the same commit, but is for the next one", async () => {
		const session = omp();
		await session.start();
		deploy(NEW);
		session.check();
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);
		deploy("3333333");
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart", "/restart"]);
	});

	test("workers and sessions without the TUI composer neither restart nor offer the tool", async () => {
		for (const options of [{ kind: "task" }, { mode: "print" }, { mode: "rpc" }]) {
			const session = omp(options);
			await session.start();
			expect(session.composer().submitted).toEqual([]);
			expect((await session.call({ reason: "x" })).isError).toBe(true);
			deploy(NEW);
			session.check();
			deploy(OLD);
		}
		expect(existsSync(join(state, `${SESSION}.json`))).toBe(false);
	});

	test("a session waiting on background jobs is not restarted, for a deploy or when asked, until the jobs are done", async () => {
		const session = omp();
		await session.start();
		session.busy.jobs = 1;
		deploy(NEW);
		session.check();
		expect(session.composer()?.submitted).toEqual([]);
		session.busy.jobs = 0;
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);

		const asking = omp();
		await asking.start();
		await asking.call({ reason: "load it" });
		asking.busy.jobs = 2;
		await asking.agentEnd();
		asking.check();
		expect(asking.composer()?.submitted).toEqual([]);
		asking.busy.jobs = 0;
		asking.check();
		expect(asking.composer()?.submitted).toEqual(["/restart"]);
	});

	test("when Enter cannot be pressed, /restart waits in the composer and the user is told to press it", async () => {
		const session = omp();
		await session.start();
		const composer = session.composer();
		composer.pressable = false;
		deploy(NEW);
		session.check();
		expect(composer.submitted).toEqual([]);
		expect(composer.draft).toBe("/restart");
		expect(session.notices.some(notice => notice.includes("Enter"))).toBe(true);
	});

	test("a restart asked for in a run that the user stops or that errors is dropped", async () => {
		for (const stopReason of ["aborted", "error"]) {
			const session = omp();
			await session.start();
			await session.call({ reason: "load it" });
			await session.agentEnd(false, stopReason);
			session.check();
			await session.agentEnd();
			session.check();
			expect(session.composer()?.submitted).toEqual([]);
		}
	});

	test("the resumed session is told to continue however long the run went on after the request", async () => {
		const session = omp();
		await session.start();
		await session.call({ reason: "load it" });
		setSystemTime(new Date(Date.now() + 30 * 60_000));
		try {
			await session.agentEnd();
			expect(session.composer()?.submitted).toEqual(["/restart"]);
			const after = omp();
			await after.start();
			after.check();
			expect(after.sent).toHaveLength(1);
			expect(after.sent[0].options.triggerTurn).toBe(true);
		} finally {
			setSystemTime();
		}
	});

	test("no restart while a done-gate check left running after a stop has not reported", async () => {
		const session = omp();
		await session.start();
		session.busy.gate = 1;
		deploy(NEW);
		session.check();
		expect(session.composer()?.submitted).toEqual([]);
		session.busy.gate = 0;
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);
	});

	test("the resume message is sent once after the session started and is idle, never from inside session_start", async () => {
		const before = omp();
		await before.start();
		await before.call({ reason: "load it" });
		await before.agentEnd();
		const after = omp();
		await after.start();
		expect(after.sent).toEqual([]);
		after.busy.idle = false;
		after.check();
		expect(after.sent).toEqual([]);
		after.busy.idle = true;
		after.check();
		after.check();
		expect(after.sent).toHaveLength(1);
		expect(after.sent[0].options.triggerTurn).toBe(true);
	});

	test("a resume message not sent yet is dropped when the session is switched away", async () => {
		const before = omp();
		await before.start();
		await before.call({ reason: "load it" });
		await before.agentEnd();
		const after = omp();
		await after.start();
		await after.start();
		after.check();
		expect(after.sent).toEqual([]);
	});

	test("a deploy restart after a run that ended normally adds the message without a turn, and still does so for the next deploy restart before any run", async () => {
		const session = omp();
		await session.start();
		await session.agentEnd(false, "stop");
		deploy(NEW);
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);

		const after = omp();
		await after.start();
		after.check();
		expect(after.sent).toHaveLength(1);
		expect(after.sent[0].options).toEqual({ triggerTurn: false });
		expect(after.sent[0].message.content).toContain("ended normally");

		deploy("3333333");
		after.check();
		expect(after.composer()?.submitted).toEqual(["/restart"]);
		const third = omp();
		await third.start();
		third.check();
		expect(third.sent).toHaveLength(1);
		expect(third.sent[0].options).toEqual({ triggerTurn: false });
	});

	test("a deploy restart after a run that did not end normally, or with no run seen, still resumes with a turn", async () => {
		for (const stopReason of ["length", "toolUse"]) {
			const session = omp();
			await session.start();
			await session.agentEnd(false, stopReason);
			deploy(NEW);
			session.check();
			const after = omp();
			await after.start();
			after.check();
			expect(after.sent).toHaveLength(1);
			expect(after.sent[0].options.triggerTurn).toBe(true);
			deploy(OLD);
		}
	});

	test("a deploy restart held back by deferred gate work resumes with a turn when the run that reports it did not end normally", async () => {
		const session = omp();
		await session.start();
		await session.agentEnd(false, "stop");
		session.busy.gate = 1;
		deploy(NEW);
		session.check();
		expect(session.composer()?.submitted).toEqual([]);
		session.busy.gate = 0;
		await session.agentEnd(false, "length");
		session.check();
		expect(session.composer()?.submitted).toEqual(["/restart"]);
		const after = omp();
		await after.start();
		after.check();
		expect(after.sent[0].options.triggerTurn).toBe(true);
	});

	test("a resume that starts a turn is a prompt attributed to the agent so omp builds the same system prompt as for the next turn; one that starts none is a custom message", async () => {
		const asked = omp();
		await asked.start();
		await asked.call({ reason: "load it" });
		await asked.agentEnd();
		const resumedAsked = omp();
		await resumedAsked.start();
		resumedAsked.check();
		expect(resumedAsked.sent.map(entry => [entry.kind, entry.attribution])).toEqual([["user", "agent"]]);

		const typed = omp({ restoredFile: SESSION_FILE });
		await typed.start();
		typed.check();
		expect(typed.sent.map(entry => [entry.kind, entry.attribution])).toEqual([["user", "agent"]]);

		const clean = omp();
		await clean.start();
		await clean.agentEnd(false, "stop");
		deploy(NEW);
		clean.check();
		const resumedClean = omp();
		await resumedClean.start();
		resumedClean.check();
		expect(resumedClean.sent.map(entry => [entry.kind, entry.message.customType])).toEqual([["custom", "session-restart"]]);
	});
});
