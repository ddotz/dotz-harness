import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slugOf } from "../checkouts/slots.ts";
import { countCommand, fixture, git, put, rows, runs, session, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture } from "./done-gate-fixture";

useGateFixtures();

const savedPath = process.env.PATH;

afterEach(() => {
	process.env.PATH = savedPath;
});

function gatedFolderWithSlot(fx: Fixture): { slot: string; folder: string; name: string } {
	put(fx.root, { ".omp/gate.json": JSON.stringify({ checks: [{ name: "folder-count", command: countCommand(fx), paths: ["**"] }] }) });
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "gate");
	const slot = realpathSync(sibling(fx, "slot", undefined));
	const name = `main-${slugOf(fx.root)}-1`;
	const bin = join(fx.base, "bin");
	mkdirSync(bin);
	const listing = join(fx.base, "ovnfs-ls.json");
	const row = { name, path: slot, source: fx.root, base: "b_1", git: true, dirty: false, created: "2026-11-23T07:04:23Z", touched: "2026-11-23T07:04:23Z" };
	writeFileSync(listing, JSON.stringify({ checkouts: [row], snapshots: [] }));
	const landing = `echo "export const landed = 1;" >> "${fx.root}/src/a.ts" && git -C "${fx.root}" commit -qam landed`;
	writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\nif [ "$1" = ls ]; then cat "${listing}"; exit 0; fi\nif [ "$1" = land ]; then ${landing}; exit 0; fi\nexit 2\n`);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${savedPath ?? ""}`;
	return { slot, folder: fx.root, name };
}

describe("done gate in a checkout slot: landing early from bash", () => {
	test("landing the session's own slot does not make the folder a repo this session changed", async () => {
		const fx = fixture(undefined);
		const { slot, folder, name } = gatedFolderWithSlot(fx);
		const s = session(fx, { cwd: slot });
		await s.prompt();
		await s.bash(`cd "${folder}" && ovnfs land ${name}`);
		expect(git(folder, "log", "-1", "--format=%s").trim()).toBe("landed");
		await s.stop();
		expect(rows(fx)[0].repos).not.toContain(folder);
		expect(runs(fx)).toBe(0);
	}, 30_000);

	test("landing another slot from the folder leaves the folder judged: this session's slot does not hold those commits", async () => {
		const fx = fixture(undefined);
		const { slot, folder } = gatedFolderWithSlot(fx);
		const s = session(fx, { cwd: slot });
		await s.prompt();
		await s.bash(`cd "${folder}" && ovnfs land main-${slugOf(folder)}-2`);
		await s.stop();
		expect(rows(fx)[0].repos).toContain(folder);
	}, 30_000);

	test("a command that only mentions the words, or lands from a session outside a slot, changes nothing", async () => {
		const fx = fixture(undefined);
		const { folder, name } = gatedFolderWithSlot(fx);
		const s = session(fx, { cwd: folder });
		await s.prompt();
		await s.bash(`cd "${folder}" && ovnfs land ${name}`);
		await s.stop();
		expect(rows(fx)[0].repos).toContain(folder);
	}, 30_000);
});
