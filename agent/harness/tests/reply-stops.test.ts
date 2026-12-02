import { describe, expect, test } from "bun:test";
import { askFindings, askWarning } from "../gate/ask.ts";
import { leftoverFindings, leftoverWarning } from "../gate/leftover.ts";
import type { Finding } from "../gate/types.ts";
import { fixture, rows, say, session, useGateFixtures } from "./done-gate-fixture";
import type { Session } from "./done-gate-fixture";

useGateFixtures();

const PUSH_LINE = "브랜치 `feature-x`를 push하고 PR을 열지 정해 주세요.";
const REAL_LINE = "- `~/`, `$HOME/`, 공백이 든 경로는 기준 복사본 쪽으로 바뀌지 않습니다.";

interface ReplyKind {
	name: string;
	findingClass: string;
	reply: string;
	fixedReply: string;
	needsEdit: boolean;
	findings: (reply: string) => Finding[];
	warning: (found: Finding[]) => string;
	refusalPins: string[];
	warningPin: string;
}

const KINDS: ReplyKind[] = [
	{ name: "asks the user in its text", findingClass: "ask:question", reply: `보고입니다.\n${PUSH_LINE}`, fixedReply: "보고입니다. push와 PR은 선택하신 대로 진행했습니다.", needsEdit: false, findings: askFindings, warning: askWarning, refusalPins: ["`ask` tool as a form", `reply line 2: ${PUSH_LINE}`], warningPin: "still asks the user something in its text" },
	{ name: "lists known unfixed items after an edit", findingClass: "leftover:unfixed", reply: `고쳤습니다.\n아직 남은 것:\n${REAL_LINE}`, fixedReply: "고쳤습니다. 경로 처리까지 같은 실행에서 끝냈습니다.", needsEdit: true, findings: leftoverFindings, warning: leftoverWarning, refusalPins: ["Fix each listed item now in this run", `reply line 3: ${REAL_LINE}`], warningPin: "still lists unfixed items" },
];

const prepare = async (s: Session, kind: ReplyKind, round: number): Promise<void> => {
	await s.prompt();
	if (kind.needsEdit) await s.editFile("docs/b.md", `# b${round}\n`);
};

for (const kind of KINDS) {
	describe(`done gate stop: a reply that ${kind.name} is sent back`, () => {
		test("with a UI the stop is refused once; the next stop of the run is let through with a warning", async () => {
			const fx = fixture(undefined);
			const s = session(fx, { hasUI: true });
			await prepare(s, kind, 2);
			await say(s, kind.reply);
			const found = kind.findings(kind.reply);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain(found[0].message);
			for (const pin of kind.refusalPins) expect(refused?.reason).toContain(pin);
			expect(rows(fx)[0].findings).toEqual({ [kind.findingClass]: 1 });
			await say(s, kind.reply);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx)).toHaveLength(2);
			expect(rows(fx)[1].findings).toBeUndefined();
			expect(rows(fx)[1].warnings).toContain(kind.warning(found));
			expect(rows(fx)[1].warnings?.[0]).toContain(kind.warningPin);
			expect(s.notices).toContain(kind.warning(found));
		}, 30_000);

		test("a reply after the fix without it passes the stop", async () => {
			const fx = fixture(undefined);
			const s = session(fx, { hasUI: true });
			await prepare(s, kind, 2);
			await say(s, kind.reply);
			expect((await s.stop())?.decision).toBe("block");
			await say(s, kind.fixedReply);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx)[1].warnings ?? []).toEqual([]);
		}, 30_000);

		test("the once-per-run refusal is spent again in the next run", async () => {
			const fx = fixture(undefined);
			const s = session(fx, { hasUI: true });
			await prepare(s, kind, 2);
			await say(s, kind.reply);
			expect((await s.stop())?.decision).toBe("block");
			expect(await s.stop()).toBeUndefined();
			await prepare(s, kind, 3);
			await say(s, kind.reply);
			expect((await s.stop())?.decision).toBe("block");
		}, 30_000);

		test("without a UI the stop is not refused", async () => {
			const fx = fixture(undefined);
			const s = session(fx, { hasUI: false });
			await prepare(s, kind, 2);
			await say(s, kind.reply);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx).every(row => row.findings === undefined)).toBe(true);
		}, 30_000);
	});
}

describe("done gate stop: a report that lists known unfixed items", () => {
	const leftover = KINDS[1];

	test("an item that names a blocker outside the agent's reach passes the stop", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { hasUI: true });
		await prepare(s, leftover, 2);
		await say(s, "고쳤습니다.\n아직 남은 것:\n- 푸시는 오너 승인 필요");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).every(row => row.findings === undefined)).toBe(true);
	}, 30_000);

	test("a run without edits is not refused", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { hasUI: true });
		await s.prompt();
		await say(s, leftover.reply);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).every(row => row.findings === undefined)).toBe(true);
	}, 30_000);

	test("a run whose only change is a bash command that writes files is refused like an edit", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { hasUI: true });
		await s.prompt();
		await s.bash("printf '# b2\\n' > docs/b.md");
		await say(s, leftover.reply);
		expect((await s.stop())?.decision).toBe("block");
		expect(rows(fx)[0].findings).toEqual({ "leftover:unfixed": 1 });
	}, 30_000);
});
