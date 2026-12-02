import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandoffResume } from "../restart/handoff-resume.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Sent = { message: { customType: string; content: string; display: boolean }; options: { deliverAs?: string; triggerTurn?: boolean } };

const START = new Date("2026-11-18T14:50:00Z");
const MINUTE = 60_000;

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "handoff-resume-"));
	previousHome = process.env.HARNESS_AGENT_HOME;
	process.env.HARNESS_AGENT_HOME = home;
	setSystemTime(START);
});

afterEach(() => {
	setSystemTime();
	if (previousHome === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = previousHome;
	rmSync(home, { recursive: true, force: true });
});

interface Session {
	typed(text: string): void;
	compacted(method?: string): void;
	sent: Sent[];
}

function session(kind = "main"): Session {
	const handlers = new Map<string, Handler[]>();
	const sent: Sent[] = [];
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		sendMessage: (message: Sent["message"], options: Sent["options"]) => sent.push({ message, options }),
	};
	createHandoffResume(pi as never);
	const ctx = { agent: { kind } };
	const fire = (name: string, event: unknown) => {
		for (const handler of handlers.get(name) ?? []) handler(event, ctx);
	};
	return {
		typed: (text) => fire("input", { type: "input", text, source: "interactive" }),
		compacted: (method) => fire("session_compact", { type: "session_compact", compactionEntry: { type: "compaction", method }, fromExtension: false }),
		sent,
	};
}

describe("handoff resume", () => {
	test("a typed /handoff makes the handoff compaction start one turn that quotes the focus verbatim", () => {
		const s = session();
		s.typed("  /handoff   keep the *wording* \"as is\"\nsecond line  ");
		s.compacted("handoff");
		expect(s.sent).toHaveLength(1);
		const { message, options } = s.sent[0];
		expect(message.customType).toBe("session-handoff");
		expect(message.display).toBe(true);
		expect(options).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(message.content).toContain("keep the *wording* \"as is\"\nsecond line");
		expect(message.content).toMatch(/Next Steps/);
		expect(message.content).toMatch(/\/handoff/);
	});

	test("a /handoff without focus text still resumes, and invents no focus", () => {
		const s = session();
		s.typed("/handoff");
		s.compacted("handoff");
		expect(s.sent).toHaveLength(1);
		expect(s.sent[0].message.content).not.toMatch(/undefined|null|""/);
	});

	test("an automatic handoff, with no /handoff typed, gets no extra turn", () => {
		const s = session();
		s.compacted("handoff");
		expect(s.sent).toEqual([]);
	});

	test("the marker is consumed: a second handoff compaction sends nothing", () => {
		const s = session();
		s.typed("/handoff go");
		s.compacted("handoff");
		s.compacted("handoff");
		expect(s.sent).toHaveLength(1);
	});

	test("a compaction of another method sends nothing", () => {
		const s = session();
		s.typed("/handoff go");
		s.compacted("context-full");
		s.compacted(undefined);
		expect(s.sent).toEqual([]);
	});

	test("any other input disarms the marker", () => {
		const s = session();
		s.typed("/handoff go");
		s.typed("actually, never mind");
		s.compacted("handoff");
		expect(s.sent).toEqual([]);
	});

	test("text that only resembles the command does not arm it", () => {
		for (const text of ["/handoffs go", "/handoff-now", "please /handoff", "handoff", "/hand off"]) {
			const s = session();
			s.typed(text);
			s.compacted("handoff");
			expect(s.sent).toEqual([]);
		}
	});

	test("the marker expires after 15 minutes and not before", () => {
		const fresh = session();
		fresh.typed("/handoff go");
		setSystemTime(new Date(START.getTime() + 15 * MINUTE - 1));
		fresh.compacted("handoff");
		expect(fresh.sent).toHaveLength(1);

		setSystemTime(START);
		const stale = session();
		stale.typed("/handoff go");
		setSystemTime(new Date(START.getTime() + 15 * MINUTE));
		stale.compacted("handoff");
		expect(stale.sent).toEqual([]);
	});

	test("a sub-agent session never arms or resumes", () => {
		const s = session("sub");
		s.typed("/handoff go");
		s.compacted("handoff");
		expect(s.sent).toEqual([]);
	});

	test("the message follows the machine's notice language", () => {
		mkdirSync(join(home, "harness"), { recursive: true });
		writeFileSync(join(home, "harness", "machine-rules.json"), JSON.stringify({ noticeLanguage: "ko" }));
		const s = session();
		s.typed("/handoff go");
		s.compacted("handoff");
		expect(s.sent[0].message.content).toMatch(/[\uAC00-\uD7A3]/);
		expect(s.sent[0].message.content).toContain("go");
	});
});
