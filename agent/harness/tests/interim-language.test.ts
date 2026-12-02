import { describe, expect, test } from "bun:test";
import { fixture, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Session } from "./done-gate-fixture";

useGateFixtures();

const KOREAN_PROMPT = "이 저장소의 테스트가 왜 실패하는지 확인하고 고쳐 주세요.";
const ENGLISH_PROMPT = "Please check why the tests of this repository fail and fix them.";
const ENGLISH_NOTE = "Committing the gate change now, then I will run the whole test suite.";
const KOREAN_NOTE = "게이트 변경을 커밋한 뒤 전체 테스트를 실행합니다.";
const KOREAN_REPORT = "보고입니다. 게이트 변경을 마쳤고 테스트도 통과했습니다.";

async function say(s: Session, text: string): Promise<void> {
	const handler = s.registered.handlers.assistant_message;
	if (!handler) throw new Error("no assistant_message handler registered");
	await handler({ message: { content: [{ type: "text", text }] } }, s.ctx);
}

describe("done gate: an interim message in another language than the user's is told to the agent at its next tool call", () => {
	test("a Korean user and an English interim message: the next tool call is nudged once", async () => {
		const s = session(fixture(undefined));
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_NOTE);
		const nudge = (await s.call("bash", { command: "git status" }))?.additionalContext;
		expect(nudge).toContain("Korean");
		expect(nudge).toContain("interim");
		expect(nudge).toContain("English");
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("a Korean user and a tool call whose intent label is English: that call is nudged; a Korean label is not", async () => {
		const s = session(fixture(undefined));
		await s.prompt(KOREAN_PROMPT);
		const nudge = (await s.call("bash", { command: "git status", i: "Checking repo status" }))?.additionalContext;
		expect(nudge).toContain("intent label");
		expect(nudge).toContain("Checking repo status");
		expect((await s.call("bash", { command: "git status", i: "저장소 상태 확인" }))?.additionalContext).toBeUndefined();
		expect((await s.call("bash", { command: "git status", i: "`PrGate` 패치 적용" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("a Korean interim message is not nudged", async () => {
		const s = session(fixture(undefined));
		await s.prompt(KOREAN_PROMPT);
		await say(s, KOREAN_NOTE);
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("an English message that is only a code block or a path is not nudged", async () => {
		const s = session(fixture(undefined));
		await s.prompt(KOREAN_PROMPT);
		await say(s, "```ts\nexport const answer = compute(value);\n```");
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
		await say(s, "agent/harness/gate/engine.ts");
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("an English user and an English message are not nudged", async () => {
		const s = session(fixture(undefined));
		await s.prompt(ENGLISH_PROMPT);
		await say(s, ENGLISH_NOTE);
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("a protocol answer and a worker are not nudged", async () => {
		const s = session(fixture(undefined));
		await s.prompt(KOREAN_PROMPT);
		await say(s, "ok");
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
		const worker = s.as("sub");
		await say(worker, ENGLISH_NOTE);
		expect((await worker.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("no nudge while the user's language is not known", async () => {
		const s = session(fixture(undefined));
		await s.prompt();
		await say(s, ENGLISH_NOTE);
		expect((await s.call("bash", { command: "git status" }))?.additionalContext).toBeUndefined();
	}, 30_000);

	test("the stop row warns once with the count of interim messages told, and does not refuse", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_NOTE);
		await s.call("bash", { command: "git status" });
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		const warnings = rows(fx).at(-1)?.warnings ?? [];
		expect(warnings.filter(warning => warning.includes("1 interim messages or tool-call intent labels this run were not in Korean"))).toHaveLength(1);
	}, 30_000);

	test("a run without an interim message in another language has no such warning", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, KOREAN_NOTE);
		await s.call("bash", { command: "git status" });
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		expect((rows(fx).at(-1)?.warnings ?? []).some(warning => warning.includes("interim"))).toBe(false);
	}, 30_000);
});
