import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slugOf } from "../checkouts/slots.ts";
import { countCommand, fixture, git, put, rows, runs, session, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const savedPath = process.env.PATH;

afterEach(() => {
	process.env.PATH = savedPath;
	setSystemTime();
});

function inSlot(fx: Fixture): { slot: string; folder: string } {
	const slot = realpathSync(sibling(fx, "slot", undefined));
	const bin = join(fx.base, "bin");
	mkdirSync(bin);
	const listing = join(fx.base, "ovnfs-ls.json");
	const row = { name: `main-${slugOf(fx.root)}-1`, path: slot, source: fx.root, base: "b_1", git: true, dirty: false, created: "2026-11-23T07:04:23Z", touched: "2026-11-23T07:04:23Z" };
	writeFileSync(listing, JSON.stringify({ checkouts: [row], snapshots: [] }));
	writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\ncat "${listing}"\n`);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${savedPath ?? ""}`;
	return { slot, folder: fx.root };
}

async function written(s: Session, tool: string, named: Record<string, unknown>, actual: string, content: string): Promise<void> {
	await s.call(tool, named);
	writeFileSync(actual, content);
	await s.result(tool, named);
}

describe("done gate in a checkout slot: the call the slot's copy really runs", () => {
	test("a write naming the folder's file is tracked as the slot's file and the folder repo is never judged", async () => {
		const fx = fixture(undefined);
		put(fx.root, { ".omp/gate.json": JSON.stringify({ checks: [{ name: "folder-count", command: countCommand(fx), paths: ["**"] }] }) });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "gate");
		const { slot, folder } = inSlot(fx);
		const s = session(fx, { cwd: slot, ran: false });
		await s.prompt();
		await written(s, "write", { path: join(folder, "src/a.ts"), content: "export const a = 2;\n" }, join(slot, "src/a.ts"), "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(`You changed 1 source file(s) in ${slot} and ran nothing after the last edit (src/a.ts).`);
		expect(refused?.reason).not.toContain(folder);
		const [row] = rows(fx);
		expect(row.repos).toEqual([slot]);
		expect(Object.keys(row.outcome)).toEqual([slot]);
		expect(runs(fx)).toBe(0);
	}, 30_000);

	test("a hashline edit whose header names the folder is tracked the same way", async () => {
		const fx = fixture(undefined);
		const { slot, folder } = inSlot(fx);
		const s = session(fx, { cwd: slot, ran: false });
		await s.prompt();
		await written(s, "edit", { input: `[${folder}/src/a.ts#1A2B]\nPUT >$:\n+export const b = 1;\n` }, join(slot, "src/a.ts"), "export const a = 1;\nexport const b = 1;\n");
		const refused = await s.stop();
		expect(refused?.reason).toContain(`in ${slot} and ran nothing`);
		expect(Object.keys(rows(fx)[0].outcome)).toEqual([slot]);
	}, 30_000);

	test("a session in the folder itself still tracks the folder's file", async () => {
		const fx = fixture(undefined);
		const { folder } = inSlot(fx);
		const s = session(fx, { cwd: folder, ran: false });
		await s.prompt();
		await written(s, "write", { path: join(folder, "src/a.ts"), content: "export const a = 2;\n" }, join(folder, "src/a.ts"), "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.reason).toContain(`in ${folder} and ran nothing`);
		expect(Object.keys(rows(fx)[0].outcome)).toEqual([folder]);
	}, 30_000);

	test("a write the guard will refuse, because it still names the folder, does not make the folder a repo of this session", async () => {
		const fx = fixture(undefined);
		put(fx.root, { ".omp/gate.json": JSON.stringify({ checks: [{ name: "folder-count", command: countCommand(fx), paths: ["**"] }] }) });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "gate");
		const { slot, folder } = inSlot(fx);
		const s = session(fx, { cwd: slot, ran: false });
		await s.prompt();
		await s.call("edit", { input: `[${folder}/we]ird/a.ts#1A2B]\nPUT >$:\n+x\n` });
		await written(s, "write", { path: join(slot, "src/a.ts"), content: "export const a = 2;\n" }, join(slot, "src/a.ts"), "export const a = 2;\n");
		await s.stop();
		expect(rows(fx)[0].repos).toEqual([slot]);
		expect(runs(fx)).toBe(0);
	}, 30_000);

	test("a call that ran on the folder, because ovnfs did not answer when it started, is not recorded as a write to the slot when ovnfs answers later", async () => {
		const fx = fixture(undefined);
		const { slot, folder } = inSlot(fx);
		const ovnfs = join(fx.base, "bin", "ovnfs");
		const answering = `#!/bin/sh\ncat "${join(fx.base, "ovnfs-ls.json")}"\n`;
		writeFileSync(ovnfs, "#!/bin/sh\nexit 1\n");
		const s = session(fx, { cwd: slot, ran: false });
		await s.prompt();
		const named = { path: join(folder, "src/a.ts"), content: "export const a = 2;\n" };
		await s.call("write", named);
		writeFileSync(join(folder, "src/a.ts"), "export const a = 2;\n");
		writeFileSync(ovnfs, answering);
		setSystemTime(new Date(Date.now() + 31_000));
		await s.result("write", named);
		setSystemTime();
		const refused = await s.stop();
		expect(refused?.reason).toContain(`in ${folder} and ran nothing`);
		expect(refused?.reason).not.toContain(`in ${slot} and ran nothing`);
	}, 30_000);
});
