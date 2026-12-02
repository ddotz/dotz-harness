import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptedNotice } from "../gate/accepted.ts";
import { askWarning } from "../gate/ask.ts";
import { waivedStop } from "../gate/decision.ts";
import { reportWarning } from "../gate/report.ts";
import type { Finding } from "../gate/types.ts";
import { noticeLanguage, replyLanguage } from "../notice.ts";
import { fixture, session, useGateFixtures } from "./done-gate-fixture";

useGateFixtures();

const HANGUL = /[\uAC00-\uD7A3]/;
const PUSH_LINE = "브랜치 `feature-x`를 push하고 PR을 열지 정해 주세요.";
const homes: string[] = [];
const saved = process.env.HARNESS_AGENT_HOME;

function useHome(rules: string | undefined): void {
	const home = mkdtempSync(join(tmpdir(), "notice-home-"));
	homes.push(home);
	if (rules !== undefined) {
		mkdirSync(join(home, "harness"), { recursive: true });
		writeFileSync(join(home, "harness", "machine-rules.json"), rules);
	}
	process.env.HARNESS_AGENT_HOME = home;
}

afterEach(() => {
	if (saved === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = saved;
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("noticeLanguage", () => {
	const languageIn = (rules: string | undefined): string => {
		useHome(rules);
		return noticeLanguage();
	};

	test("is English without the file, without the field, and for garbage", () => {
		expect(languageIn(undefined)).toBe("en");
		expect(languageIn("{}")).toBe("en");
		expect(languageIn("not json")).toBe("en");
		expect(languageIn('{"noticeLanguage":"fr"}')).toBe("en");
		expect(languageIn('{"noticeLanguage":7}')).toBe("en");
		expect(languageIn("null")).toBe("en");
	});

	test("follows the file for ko and en", () => {
		expect(languageIn('{"noticeLanguage":"ko"}')).toBe("ko");
		expect(languageIn('{"noticeLanguage":"en"}')).toBe("en");
	});
});

describe("replyLanguage", () => {
	const pinIn = (rules: string | undefined): string | undefined => {
		useHome(rules);
		return replyLanguage();
	};

	test("is undefined without the file, without the field, and for garbage", () => {
		expect(pinIn(undefined)).toBeUndefined();
		expect(pinIn("{}")).toBeUndefined();
		expect(pinIn("not json")).toBeUndefined();
		expect(pinIn('{"replyLanguage":"fr"}')).toBeUndefined();
		expect(pinIn('{"noticeLanguage":"ko"}')).toBeUndefined();
	});

	test("follows the file for ko and en", () => {
		expect(pinIn('{"replyLanguage":"ko"}')).toBe("ko");
		expect(pinIn('{"replyLanguage":"en"}')).toBe("en");
	});
});

describe("the warnings and decision notices of the gate", () => {
	const found: Finding[] = [{ stage: "ask", class: "question", message: "reply line 2: 정해 주세요", line: 2, text: "정해 주세요" }];
	const reasons = (): string[] => waivedStop([], "checked by hand").notices;

	test("with noticeLanguage ko they are Korean and keep the facts", () => {
		useHome(JSON.stringify({ noticeLanguage: "ko" }));
		const ask = askWarning(found);
		expect(ask).toMatch(HANGUL);
		expect(ask).toContain("reply line 2: 정해 주세요");
		expect(ask).toContain("`ask`");
		expect(reportWarning(found)).toContain("report:question");
		expect(reportWarning(found)).toMatch(HANGUL);
		const [waived] = reasons();
		expect(waived).toMatch(HANGUL);
		expect(waived).toContain("/gate-ok");
		expect(waived).toContain("checked by hand");
		expect(acceptedNotice([{ file: "a.ts", line: 3, text: "why(spec): x" }]).title).toMatch(HANGUL);
	});

	test("with noticeLanguage en the same notices stay English", () => {
		const english: Finding[] = [{ stage: "ask", class: "question", message: "reply line 2: pick one", line: 2, text: "pick one" }];
		useHome(JSON.stringify({ noticeLanguage: "en" }));
		expect(askWarning(english)).not.toMatch(HANGUL);
		expect(reportWarning(english)).not.toMatch(HANGUL);
		expect(reasons()).toEqual(["done-gate: /gate-ok let this stop through (checked by hand)."]);
	});
});

describe("the refusal notice of the done gate", () => {
	async function refusalNotice(rules: string | undefined): Promise<string | undefined> {
		useHome(rules);
		const s = session(fixture(undefined), { hasUI: true });
		await s.prompt();
		const handler = s.registered.handlers.assistant_message;
		if (!handler) throw new Error("no assistant_message handler registered");
		await handler({ message: { content: [{ type: "text", text: PUSH_LINE }] } }, s.ctx);
		expect((await s.stop())?.decision).toBe("block");
		return s.notices.find(note => note.startsWith("done-gate:") && note.includes("ask:question"));
	}

	test("is Korean when machine-rules.json sets noticeLanguage ko", async () => {
		const refused = await refusalNotice('{"noticeLanguage":"ko"}');
		expect(refused).toBeDefined();
		expect(refused).toMatch(HANGUL);
	}, 30_000);

	test("is English when the file is absent", async () => {
		const refused = await refusalNotice(undefined);
		expect(refused).toContain("refused (ask:question)");
		expect(refused).not.toMatch(HANGUL);
	}, 30_000);
});

describe("the /doctor notice", () => {
	async function doctorNotices(language: string | undefined): Promise<string> {
		useHome(language ? JSON.stringify({ noticeLanguage: language }) : undefined);
		const mod = await import(`../../extensions/harness-tools.ts?notice=${language ?? "none"}`);
		const handlers: Record<string, (args: unknown, ctx: object) => Promise<void>> = {};
		const noop = () => ({});
		const schema: object = new Proxy(noop, { get: () => () => schema, apply: () => schema });
		const zod = { object: () => schema, number: () => schema, boolean: () => schema };
		mod.default({ zod, on: noop, registerCommand: (n: string, c: { handler: (typeof handlers)[string] }) => (handlers[n] = c.handler), registerTool: noop, sendUserMessage: noop });
		const notes: string[] = [];
		await handlers.doctor?.("", { agent: { kind: "main" }, cwd: process.cwd(), ui: { notify: (t: string) => notes.push(t) }, sessionManager: {} });
		return notes.join("\n");
	}

	test("follows noticeLanguage from machine-rules.json", async () => {
		expect(await doctorNotices("ko")).toMatch(/[가-힣]/);
		const english = await doctorNotices(undefined);
		expect(english).toContain("session file:");
		expect(english).toContain("large session check skipped");
		expect(english).not.toContain("세션 파일");
	}, 60_000);
});
