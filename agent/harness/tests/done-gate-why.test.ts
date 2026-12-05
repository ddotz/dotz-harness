import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseRow, render, summarize } from "../gate-stats";
import { edit, fixture, outcomes, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const WHY = "// why(protocol): header names are case-insensitive per RFC 9110\n";
const EXCUSE = "// workaround for the broken parser\n";
const HEADING = "accepted as constraints from outside the code";

const whyLines = (count: number): string => Array.from({ length: count }, (_, index) => `// why(spec): RFC 9110 header names are case-insensitive, rule ${index + 1}\n`).join("");
const whyNotices = (s: Session): string[] => s.notices.filter(notice => notice.includes(HEADING));

async function editedRun(fx: Fixture, content: string, options: { cwd?: string } = {}): Promise<Session> {
	const s = session(fx, options);
	await s.prompt();
	await s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", content);
	return s;
}

describe("done gate: accepted why comments are shown at an allowed stop", () => {
	beforeEach(() => {
		process.env.DONE_GATE_NO_COMMENTS = "1";
	});
	afterEach(() => {
		delete process.env.DONE_GATE_NO_COMMENTS;
	});

	test("without DONE_GATE_NO_COMMENTS=1, plain comments are allowed without blocking", async () => {
		delete process.env.DONE_GATE_NO_COMMENTS;
		const fx = fixture(undefined);
		const s = await editedRun(fx, `${EXCUSE}export const a = 2;\n`);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("the user is notified once with file:line and text under a heading, and the row carries the list", async () => {
		const fx = fixture(undefined);
		const s = await editedRun(fx, `${WHY}export const a = 2;\n`);
		expect(await s.stop()).toBeUndefined();
		const notices = whyNotices(s);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("should be checked");
		expect(notices[0]).toContain("`src/a.ts:1` why(protocol): header names are case-insensitive per RFC 9110");
		expect(rows(fx)[0].why).toEqual([{ file: "src/a.ts", line: 1, text: "why(protocol): header names are case-insensitive per RFC 9110" }]);
		expect(outcomes(fx)).toEqual(["no-gate"]);
	}, 30_000);

	test("at most ten comments are listed, then the count of the rest; the row keeps all of them", async () => {
		const fx = fixture(undefined);
		const s = await editedRun(fx, `${whyLines(12)}export const a = 2;\n`);
		expect(await s.stop()).toBeUndefined();
		const [notice] = whyNotices(s);
		expect(notice.split("\n").filter(line => line.includes("src/a.ts:"))).toHaveLength(10);
		expect(notice).toContain("`src/a.ts:10`");
		expect(notice).not.toContain("`src/a.ts:11`");
		expect(notice).toContain("2 more");
		expect(rows(fx)[0].why).toHaveLength(12);
	}, 30_000);

	test("a stop without an accepted why comment has no notice and no why in its row", async () => {
		const fx = fixture(undefined);
		const s = await editedRun(fx, "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(whyNotices(s)).toEqual([]);
		expect(Object.hasOwn(rows(fx)[0], "why")).toBe(false);
	}, 30_000);

	test("a refused stop shows nothing; the allowed stop after the fix shows the why comment once", async () => {
		const fx = fixture(undefined);
		const s = await editedRun(fx, `${EXCUSE}${WHY}export const a = 2;\n`);
		expect((await s.stop())?.decision).toBe("block");
		expect(whyNotices(s)).toEqual([]);
		expect(Object.hasOwn(rows(fx)[0], "why")).toBe(false);
		edit(fx, "src/a.ts", `${WHY}export const a = 2;\n`);
		expect(await s.stop()).toBeUndefined();
		expect(whyNotices(s)).toHaveLength(1);
		expect(rows(fx).map(row => row.why?.length)).toEqual([undefined, 1]);
	}, 30_000);

	test("in a repo that is not the working directory, the file is written with the repo path", async () => {
		const fx = fixture(undefined);
		const s = await editedRun(fx, `${WHY}export const a = 2;\n`, { cwd: fx.base });
		expect(await s.stop()).toBeUndefined();
		const [notice] = whyNotices(s);
		expect(notice).toContain(`\`${join(fx.root, "src/a.ts")}:1\``);
		expect(rows(fx)[0].why?.[0].file).toBe(join(fx.root, "src/a.ts"));
	}, 30_000);
});

describe("done gate: gate-stats counts the accepted why comments", () => {
	const line = (why: unknown) => JSON.stringify({ at: "2026-11-16T01:00:00.000Z", session: "s", cwd: "/w", changed: 1, skills: [], outcome: { "/r": "no-gate" }, ...(why === undefined ? {} : { why }) });
	const entry = (text: string) => ({ file: "a.ts", line: 1, text });

	test("parseRow keeps well-formed entries and drops malformed ones", () => {
		const row = parseRow(line([entry("why(spec): RFC 9110 header names"), { file: "a.ts" }, "x"]));
		expect(row?.why).toEqual([entry("why(spec): RFC 9110 header names")]);
		expect(parseRow(line(undefined))?.why).toBeUndefined();
	});

	test("the summary sums the comments of the period and the report prints the number", () => {
		const rowsOf = [parseRow(line([entry("a"), entry("b")])), parseRow(line([entry("c")])), parseRow(line(undefined))].flatMap(row => (row ? [row] : []));
		const summary = summarize(rowsOf);
		expect(summary.whyAccepted).toBe(3);
		expect(render(summary, 7)).toContain("why comments accepted as outside constraints (to check): 3");
		expect(render(summarize([]), 7)).toContain("why comments accepted as outside constraints (to check): 0");
	});
});
