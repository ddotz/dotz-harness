import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isProtocolAnswer, reportFindings } from "../gate/report.ts";
import { edit, fixture, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

afterEach(() => {
	delete process.env.DOTZ_RUNTIME;
});

const NUDGE = "has not read skill://ulw";
const PROMPT = "src/a.ts 의 상수를 고쳐 주세요";
const PASSING = { checks: [{ name: "check", command: "true", paths: ["src/**"] }] };
const REPLY = "I changed the constant.\n**Done** and verified.";

async function say(s: Session, value: string): Promise<void> {
	const handler = s.registered.handlers.assistant_message;
	if (!handler) throw new Error("no assistant_message handler registered");
	await handler({ message: { content: [{ type: "text", text: value }] } }, s.ctx);
}

async function boldEnglishReplyToKoreanUserAfterUnroutedEdit(fx: Fixture): Promise<{ nudge: string | undefined; stop: Awaited<ReturnType<Session["stop"]>> }> {
	const s = session(fx);
	await s.prompt(PROMPT);
	const nudge = (await s.call("task", { tasks: [{ agent: "task", task: "Fix src/a.ts" }] }))?.additionalContext;
	edit(fx, "src/a.ts", "export const a = 2;\n");
	await say(s, REPLY);
	return { nudge, stop: await s.stop() };
}

describe("done gate in a dotz session", () => {
	test("English prose with a bold line stops clean and the first writing worker spawn gets no ulw nudge", async () => {
		process.env.DOTZ_RUNTIME = "omp";
		const fx = fixture(PASSING);
		const { nudge, stop } = await boldEnglishReplyToKoreanUserAfterUnroutedEdit(fx);
		expect(nudge).toBeUndefined();
		expect(stop).toBeUndefined();
		expect(rows(fx).at(-1)?.findings).toBeUndefined();
	}, 30_000);

	test("the same run outside dotz is refused for the reply and gets the nudge", async () => {
		const fx = fixture(PASSING);
		const { nudge, stop } = await boldEnglishReplyToKoreanUserAfterUnroutedEdit(fx);
		expect(nudge).toContain(NUDGE);
		expect(stop?.decision).toBe("block");
		expect(Object.keys(rows(fx)[0].findings ?? {}).some(name => name.startsWith("report:"))).toBe(true);
	}, 30_000);

	test("an empty DOTZ_RUNTIME is not a dotz session", async () => {
		process.env.DOTZ_RUNTIME = "";
		const fx = fixture(PASSING);
		const { nudge, stop } = await boldEnglishReplyToKoreanUserAfterUnroutedEdit(fx);
		expect(nudge).toContain(NUDGE);
		expect(stop?.decision).toBe("block");
	}, 30_000);

	test("a failing check still refuses", async () => {
		process.env.DOTZ_RUNTIME = "omp";
		const fx = fixture({ checks: [{ name: "check", command: "echo broken; exit 1", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt(PROMPT);
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await say(s, "상수를 고쳤습니다.");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('check "check" failed');
	}, 30_000);

	test("a protocol answer stops clean in any session", async () => {
		for (const reply of ["ok", " - ", "[later]"]) {
			const fx = fixture(undefined);
			const s = session(fx);
			await s.prompt(PROMPT);
			await say(s, reply);
			expect(await s.stop()).toBeUndefined();
		}
	}, 30_000);
});

describe("isProtocolAnswer: the replies of the dotz protocol", () => {
	test("exactly ok, - or [later] after trimming", () => {
		for (const reply of ["ok", " - ", "[later]", "\n ok \n"]) expect(isProtocolAnswer(reply)).toBe(true);
		for (const reply of ["okay", "ok.", "[later] text", "OK", "--", ""]) expect(isProtocolAnswer(reply)).toBe(false);
	});

	test("reportFindings passes them for a Korean user and still finds okay", () => {
		for (const reply of ["ok", " - ", "[later]"]) {
			expect(reportFindings({ reply, user: "hangul", blocked: false })).toEqual([]);
			expect(reportFindings({ reply, user: "hangul", blocked: false, waited: '"check" passed' })).toEqual([]);
		}
		for (const reply of ["okay", "ok.", "[later] text"]) {
			expect(reportFindings({ reply, user: "hangul", blocked: false }).map(found => found.class)).toEqual(["language"]);
		}
	});
});
