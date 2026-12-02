import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fixture, session, useGateFixtures } from "./done-gate-fixture";

useGateFixtures();

const NUDGE = "has not read skill://ulw";

const src = (fx: { root: string }, name: string) => join(fx.root, `src/${name}.ts`);

describe("done gate: the ulw router reminder at a HEAVY step", () => {
	test("three source files edited get no reminder; the fourth distinct file carries it, once", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("src 아래 파일들의 버그를 고쳐 주세요");
		for (const name of ["a", "b", "c"]) expect(await s.call("edit", { path: src(fx, name) })).toBeUndefined();
		expect(await s.call("edit", { path: src(fx, "a") })).toBeUndefined();
		expect((await s.call("edit", { path: src(fx, "d") }))?.additionalContext).toContain(NUDGE);
		expect(await s.call("edit", { path: src(fx, "e") })).toBeUndefined();
	}, 30_000);

	test("the files count per run: small fixes in separate runs of one session never add up to a reminder", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("src/a.ts 의 버그를 고쳐 주세요");
		for (const name of ["a", "b"]) await s.call("edit", { path: src(fx, name) });
		await s.stop();
		await s.prompt("다른 버그도 고쳐 주세요");
		for (const name of ["c", "d", "e"]) expect(await s.call("edit", { path: src(fx, name) })).toBeUndefined();
		expect((await s.call("edit", { path: src(fx, "f") }))?.additionalContext).toContain(NUDGE);
	}, 30_000);

	test("a session that read skill://ulw, in this run or an earlier one, gets no reminder", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("src/a.ts 의 버그를 고쳐 주세요");
		await s.call("read", { path: "skill://ulw" });
		expect(await s.stop()).toBeUndefined();
		await s.prompt("이어서 src/b.ts 도 고쳐 주세요");
		for (const name of ["b", "c", "d", "e"]) expect(await s.call("edit", { path: src(fx, name) })).toBeUndefined();
	}, 30_000);

	test("an edit of a non-source file and a worker's source edits do not count towards the three files", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("README 를 고쳐 주세요");
		expect(await s.call("edit", { path: join(fx.root, "README.md") })).toBeUndefined();
		for (const name of ["a", "b", "c", "d"]) expect(await s.as("worker").call("edit", { path: src(fx, name) })).toBeUndefined();
		for (const name of ["a", "b", "c"]) expect(await s.call("edit", { path: src(fx, name) })).toBeUndefined();
	}, 30_000);

	test("the first writing task spawn carries the reminder, once; a later spawn and the edits get none", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("src/a.ts 의 버그를 워커에게 맡겨 주세요");
		expect((await s.call("task", { tasks: [{ agent: "task", task: "Fix src/a.ts" }] }))?.additionalContext).toContain(NUDGE);
		expect(await s.call("task", { tasks: [{ task: "Fix src/b.ts" }] })).toBeUndefined();
		for (const name of ["a", "b", "c", "d"]) expect(await s.call("edit", { path: src(fx, name) })).toBeUndefined();
	}, 30_000);

	test("a mixed spawn counts as writing, a scout-only spawn does not and leaves the reminder for later", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("코드를 조사해 주세요");
		expect(await s.call("task", { tasks: [{ agent: "scout", task: "Map callers" }, { agent: "explore", task: "Find x" }] })).toBeUndefined();
		expect((await s.call("task", { tasks: [{ agent: "scout", task: "Map callers" }, { agent: "sonic", task: "Fix x" }] }))?.additionalContext).toContain(NUDGE);
	}, 30_000);

	test("a git apply carries the reminder, a git status does not", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("패치를 적용해 주세요");
		expect(await s.call("bash", { command: "git status" })).toBeUndefined();
		expect((await s.call("bash", { command: "git apply /tmp/u1.patch" }))?.additionalContext).toContain(NUDGE);
		expect(await s.call("bash", { command: "git apply /tmp/u2.patch" })).toBeUndefined();
	}, 30_000);

	test("a session that read skill://ulw gets no reminder at a task spawn", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("src/a.ts 의 버그를 워커에게 맡겨 주세요");
		await s.call("read", { path: "skill://ulw" });
		expect(await s.call("task", { tasks: [{ agent: "task", task: "Fix src/a.ts" }] })).toBeUndefined();
	}, 30_000);
});
