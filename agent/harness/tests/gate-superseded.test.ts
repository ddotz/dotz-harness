import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import doneGate from "../../extensions/done-gate";
import type { AssistantTextContext } from "../gate/host.ts";
import { commitGate, dies, edit, eventually, fixture, outcomes, pidFile, pidOf, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const FAILING = { checks: [{ name: "check", command: "echo nope; exit 3", paths: ["src/**"] }] };
const ROW = /^done-gate sent this reply back \((.*)\); the report after the fix follows\. \/gate-show shows it again\.$/;

interface Screen {
	s: Session;
	rerendered: number[];
	reply(at: number, text?: string): Promise<void>;
	draw(at: number, options?: { contentIndex?: number; content?: unknown[]; text?: string; streaming?: boolean }): string | undefined;
}

let clock = 1_800_000_000_000;
const nextAt = (): number => (clock += 1000);

function screen(fx: Fixture, options: { hasUI?: boolean; rerender?: boolean } = {}): Screen {
	let renderer: ((context: AssistantTextContext) => string | undefined) | undefined;
	const s = session(fx, { hasUI: options.hasUI ?? true, register: pi => doneGate({ ...pi, registerAssistantTextRenderer: drawn => void (renderer = drawn) }) });
	const rerendered: number[] = [];
	s.ctx.ui = { notify: notice => void s.notices.push(notice), ...(options.rerender === false ? {} : { rerenderMessage: (at: number) => void rerendered.push(at) }) };
	return {
		s,
		rerendered,
		reply: async (at, text = REPORT) => {
			const handler = s.registered.handlers.assistant_message;
			if (!handler) throw new Error("no assistant_message handler registered");
			await handler({ message: { content: [{ type: "text", text }], timestamp: at } }, s.ctx);
		},
		draw: (at, { contentIndex = 0, content = [{ type: "text", text: REPORT }], text = REPORT, streaming = false } = {}) => {
			if (!renderer) throw new Error("no assistant text renderer registered");
			return renderer({ message: { timestamp: at, content }, contentIndex, text, streaming });
		},
	};
}

async function changed(sc: Screen, fx: Fixture, content = "export const a = 2;\n"): Promise<void> {
	await sc.s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", content);
}

const classesOf = (row: string | undefined): string | undefined => ROW.exec(row ?? "")?.[1];

describe("done gate: a reply the gate sent back is drawn as one row", () => {
	test("a refused stop of an interactive session collapses the reply that ended the turn and redraws it once; other replies draw unchanged", async () => {
		const fx = fixture(FAILING);
		const sc = screen(fx);
		await sc.s.prompt("Please fix the constant in src/a.ts");
		await changed(sc, fx);
		const refused = nextAt();
		await sc.reply(refused);
		expect((await sc.s.stop())?.decision).toBe("block");
		expect(sc.rerendered).toEqual([refused]);
		expect(classesOf(sc.draw(refused))).toBe("checks:failed");
		expect(sc.draw(nextAt())).toBeUndefined();
	}, 30_000);

	test("a reply with several text blocks draws the row on its first text block and nothing on the others", async () => {
		const fx = fixture(FAILING);
		const sc = screen(fx);
		await sc.s.prompt();
		await changed(sc, fx);
		const refused = nextAt();
		await sc.reply(refused);
		expect((await sc.s.stop())?.decision).toBe("block");
		const content = [{ type: "thinking", thinking: "x" }, { type: "text", text: "a" }, { type: "text", text: "b" }];
		expect(classesOf(sc.draw(refused, { contentIndex: 1, content }))).toBe("checks:failed");
		expect(sc.draw(refused, { contentIndex: 2, content })).toBe("");
	}, 30_000);

	test("a headless session, or a host without rerenderMessage, collapses nothing", async () => {
		for (const options of [{ hasUI: false }, { rerender: false }]) {
			const fx = fixture(FAILING);
			const sc = screen(fx, options);
			await sc.s.prompt();
			await changed(sc, fx);
			const refused = nextAt();
			await sc.reply(refused);
			expect((await sc.s.stop())?.decision).toBe("block");
			expect(sc.rerendered).toEqual([]);
			expect(sc.draw(refused)).toBeUndefined();
		}
	}, 30_000);

	test("a check that fails after an allowed stop and is delivered as a new turn collapses the reply of that stop", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		commitGate(fx, { checks: [{ name: "slow", command: `until [ -f "${hold}" ]; do sleep 0.05; done; exit 1`, paths: ["src/**"] }] });
		const sc = screen(fx);
		await sc.s.prompt("Please fix the constant in src/a.ts");
		await changed(sc, fx);
		const allowed = nextAt();
		await sc.reply(allowed);
		expect(await sc.s.stop()).toBeUndefined();
		expect(sc.rerendered).toEqual([]);
		expect(sc.draw(allowed)).toBeUndefined();
		writeFileSync(hold, "");
		await eventually(() => sc.s.registered.sent.length > 0);
		expect(sc.rerendered).toEqual([allowed]);
		expect(classesOf(sc.draw(allowed))).toBe("checks:failed");
	}, 30_000);

	test("/gate-show draws the sent-back replies in full and folds them again on the second call; with none it says so", async () => {
		const fx = fixture(FAILING);
		const sc = screen(fx);
		await sc.s.command("gate-show");
		expect(sc.s.notices.at(-1)).toBe("done-gate: no reply of this session was sent back.");
		await sc.s.prompt();
		await changed(sc, fx);
		const refused = nextAt();
		await sc.reply(refused);
		expect((await sc.s.stop())?.decision).toBe("block");
		await sc.s.command("gate-show");
		expect(sc.rerendered).toEqual([refused, refused]);
		expect(sc.draw(refused)).toBeUndefined();
		expect(sc.s.notices.at(-1)).toBe("done-gate: 1 reply the gate sent back is shown in full; /gate-show folds it again.");
		await sc.s.command("gate-show");
		expect(sc.rerendered).toEqual([refused, refused, refused]);
		expect(classesOf(sc.draw(refused))).toBe("checks:failed");
		expect(sc.s.notices.at(-1)).toBe("done-gate: 1 reply the gate sent back is folded into one row; /gate-show shows it again.");
	}, 30_000);

	test("an allowed stop after the fix stays drawn in full; a new run keeps the earlier row; leaving the session forgets its rows", async () => {
		const fx = fixture({ checks: [{ name: "check", command: 'grep -q "a = 3" src/a.ts', paths: ["src/**"] }] });
		const sc = screen(fx);
		await sc.s.prompt();
		await changed(sc, fx);
		const refused = nextAt();
		await sc.reply(refused);
		expect((await sc.s.stop())?.decision).toBe("block");
		await changed(sc, fx, "export const a = 3;\n");
		const fixed = nextAt();
		await sc.reply(fixed);
		expect(await sc.s.stop()).toBeUndefined();
		expect(sc.rerendered).toEqual([refused]);
		expect(sc.draw(fixed)).toBeUndefined();
		await sc.s.prompt("Next please");
		expect(classesOf(sc.draw(refused))).toBe("checks:failed");
		await sc.s.switchSession();
		expect(sc.draw(refused)).toBeUndefined();
	}, 30_000);

	test("a stop let through by /gate-ok or at the cap of refusals stays drawn in full", async () => {
		const waived = fixture(FAILING);
		const ok = screen(waived);
		await ok.s.prompt();
		await changed(ok, waived);
		await ok.s.command("gate-ok", "the user knows");
		const waivedAt = nextAt();
		await ok.reply(waivedAt);
		expect(await ok.s.stop()).toBeUndefined();
		expect(ok.rerendered).toEqual([]);
		expect(ok.draw(waivedAt)).toBeUndefined();

		const capped = fixture(FAILING);
		const cap = screen(capped);
		await cap.s.prompt();
		await changed(cap, capped);
		const replies: number[] = [];
		for (let i = 0; i < 4; i++) {
			replies.push(nextAt());
			await cap.reply(replies[i]);
			await cap.s.stop();
		}
		expect(outcomes(capped)).toEqual(["blocked", "blocked", "blocked", "unsatisfied"]);
		expect(cap.rerendered).toEqual(replies.slice(0, 3));
		expect(cap.draw(replies[3])).toBeUndefined();
		await cap.s.shutdown();
		for (const at of replies) expect(cap.draw(at)).toBeUndefined();
	}, 30_000);

	for (const when of ["after", "before"] as const) {
		test(`a check left by an allowed stop that fails ${when} the next run's stop collapses the reply of the stop that left it, not the next run's`, async () => {
			const fx = fixture({ checks: [] });
			const hold = join(fx.base, "hold");
			const pid = pidFile(fx, "slow.pid");
			process.env.DONE_GATE_STOP_BUDGET_MS = "200";
			commitGate(fx, { checks: [{ name: "slow", command: `echo $$ > "${pid}"; until [ -f "${hold}" ]; do sleep 0.05; done; exit 1`, paths: ["src/**"] }] });
			const sc = screen(fx);
			await sc.s.prompt("Please fix the constant in src/a.ts");
			await changed(sc, fx);
			const left = nextAt();
			await sc.reply(left);
			expect(await sc.s.stop()).toBeUndefined();
			await sc.s.prompt("What is 2+2?");
			const next = nextAt();
			await sc.reply(next, "Four.");
			if (when === "before") {
				writeFileSync(hold, "");
				expect(await dies(pidOf(pid))).toBe(true);
			}
			await sc.s.stop();
			if (when === "after") writeFileSync(hold, "");
			await eventually(() => sc.s.registered.sent.length > 0);
			expect(sc.rerendered).toEqual([left]);
			expect(classesOf(sc.draw(left))).toBe("checks:failed");
			expect(sc.draw(next)).toBeUndefined();
		}, 30_000);
	}

	test("a reply sent back after /gate-show expanded the earlier ones is drawn as one row; /gate-show then expands only it", async () => {
		const fx = fixture(FAILING);
		const sc = screen(fx);
		await sc.s.prompt();
		await changed(sc, fx);
		const first = nextAt();
		await sc.reply(first);
		const firstStop = await sc.s.stop();
		expect(firstStop?.decision).toBe("block");
		await sc.s.command("gate-show");
		await sc.s.resume(firstStop?.reason ?? "");
		await changed(sc, fx, "export const a = 7;\n");
		const second = nextAt();
		await sc.reply(second, "Still failing, I tried again.");
		expect((await sc.s.stop())?.decision).toBe("block");
		expect(sc.draw(first)).toBeUndefined();
		expect(classesOf(sc.draw(second))).toBe("checks:failed");
		expect(sc.rerendered).toEqual([first, first, second]);
		await sc.s.command("gate-show");
		expect(sc.rerendered).toEqual([first, first, second, second]);
		expect(sc.draw(second)).toBeUndefined();
		expect(sc.s.notices.at(-1)).toBe("done-gate: 2 replies the gate sent back are shown in full; /gate-show folds them again.");
		await sc.s.command("gate-show");
		expect(sc.rerendered).toEqual([first, first, second, second, first, second]);
		expect(classesOf(sc.draw(first))).toBe("checks:failed");
		expect(classesOf(sc.draw(second))).toBe("checks:failed");
		expect(sc.s.notices.at(-1)).toBe("done-gate: 2 replies the gate sent back are folded into one row; /gate-show shows them again.");
	}, 30_000);
});

describe("the assistant text renderer strips markdown the terminal shows raw", () => {
	const MARKDOWN = "**Done** first.\n## Summary\n| name | value |\n|---|---|\n| a | 1 |\n```md\n**kept**\n```";

	test("a finished reply is drawn without bold, heading marks and table rows; fenced code stays", async () => {
		const sc = screen(fixture(undefined));
		await sc.s.prompt();
		expect(sc.draw(nextAt(), { text: MARKDOWN })).toBe("Done first.\nSummary\n- name - value\n- a - 1\n```md\n**kept**\n```");
		expect(sc.draw(nextAt(), { text: "```md\n**kept**\n# kept\n```" })).toBeUndefined();
		expect(sc.draw(nextAt(), { text: "Plain prose with `**code**`." })).toBeUndefined();
	}, 30_000);

	test("a reply still streaming, or a block without text, is drawn unchanged", async () => {
		const sc = screen(fixture(undefined));
		await sc.s.prompt();
		expect(sc.draw(nextAt(), { text: MARKDOWN, streaming: true })).toBeUndefined();
		expect(sc.draw(nextAt(), { text: undefined as unknown as string })).toBeUndefined();
	}, 30_000);

	test("a reply the gate sent back keeps its folded row, and is stripped once shown in full", async () => {
		const fx = fixture(FAILING);
		const sc = screen(fx);
		await sc.s.prompt();
		await changed(sc, fx);
		const refused = nextAt();
		await sc.reply(refused, MARKDOWN);
		expect((await sc.s.stop())?.decision).toBe("block");
		expect(classesOf(sc.draw(refused, { text: MARKDOWN }))).toBe("checks:failed");
		await sc.s.command("gate-show");
		expect(sc.draw(refused, { text: MARKDOWN })).toStartWith("Done first.");
	}, 30_000);

	test("a dotz session draws every reply unchanged", async () => {
		process.env.DOTZ_RUNTIME = "omp";
		const sc = screen(fixture(undefined));
		await sc.s.prompt();
		expect(sc.draw(nextAt(), { text: MARKDOWN })).toBeUndefined();
	}, 30_000);
});
