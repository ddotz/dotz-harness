import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { claim, dropClaims, liveClaims, livePeers, register, type PeerRecord } from "../peers/bus.ts";

const root = mkdtempSync(join(tmpdir(), "peer-claims-"));
let dir: string;
let counter = 0;

const NOW = 1_800_000_000_000;

function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", "0"]);
	return child.pid;
}

const claimFile = (slot: string) => join(dir, `${slot}.claim.json`);

beforeEach(() => {
	dir = join(root, `d${counter++}`);
	rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("launch claims", () => {
	test("a claim written by a live pid is returned with its fields", () => {
		claim(dir, "main-app-1", process.pid, NOW);
		expect(liveClaims(dir, NOW + 1000)).toEqual([{ slot: "main-app-1", shellPid: process.pid, at: NOW }]);
		expect(existsSync(claimFile("main-app-1"))).toBe(true);
	});

	test("a claim 90 s old or older is deleted and not returned, a younger one stays", () => {
		claim(dir, "main-app-1", process.pid, NOW);
		expect(liveClaims(dir, NOW + 89_999).map(c => c.slot)).toEqual(["main-app-1"]);
		expect(liveClaims(dir, NOW + 90_000)).toEqual([]);
		expect(existsSync(claimFile("main-app-1"))).toBe(false);
	});

	test("a claim whose pid is dead is deleted and not returned", () => {
		claim(dir, "main-app-1", deadPid(), NOW);
		expect(liveClaims(dir, NOW)).toEqual([]);
		expect(existsSync(claimFile("main-app-1"))).toBe(false);
	});

	test("a torn claim file is deleted and not returned", () => {
		claim(dir, "main-app-2", process.pid, NOW);
		writeFileSync(claimFile("main-app-1"), '{"slot":"main-app-1","shellP');
		writeFileSync(claimFile("main-app-3"), JSON.stringify({ slot: "main-app-3", shellPid: "x", at: NOW }));
		expect(liveClaims(dir, NOW).map(c => c.slot)).toEqual(["main-app-2"]);
		expect(existsSync(claimFile("main-app-1"))).toBe(false);
		expect(existsSync(claimFile("main-app-3"))).toBe(false);
	});

	test("liveClaims on a missing directory is empty and creates nothing", () => {
		expect(liveClaims(dir, NOW)).toEqual([]);
		expect(existsSync(dir)).toBe(false);
	});

	test("claims for different slots coexist and rewriting one replaces it", () => {
		claim(dir, "main-app-1", process.pid, NOW);
		claim(dir, "main-app-2", process.pid, NOW + 5);
		claim(dir, "main-app-1", process.pid, NOW + 10);
		const claims = liveClaims(dir, NOW + 20);
		expect(claims.map(c => [c.slot, c.at]).sort()).toEqual([["main-app-1", NOW + 10], ["main-app-2", NOW + 5]]);
		expect(readdirSync(dir).filter(f => f.endsWith(".tmp"))).toEqual([]);
	});

	test("dropClaims removes only the named slot's claim", () => {
		claim(dir, "main-app-1", process.pid, NOW);
		claim(dir, "main-app-2", process.pid, NOW);
		dropClaims(dir, "main-app-1");
		expect(liveClaims(dir, NOW).map(c => c.slot)).toEqual(["main-app-2"]);
		dropClaims(dir, "main-app-9");
		expect(liveClaims(dir, NOW).map(c => c.slot)).toEqual(["main-app-2"]);
	});

	test("livePeers over a directory holding a peer record and claims returns only the peer and leaves the claims", () => {
		const peer: PeerRecord = { id: "01a1aaaa", name: "alpha", cwd: "/tmp/x", pid: process.pid, startedAt: "2026-11-23T00:00:00.000Z" };
		register(dir, peer);
		claim(dir, "main-app-1", process.pid, Date.now());
		claim(dir, "main.dotted-2", process.pid, Date.now());
		expect(livePeers(dir)).toEqual([peer]);
		expect(existsSync(claimFile("main-app-1"))).toBe(true);
		expect(existsSync(claimFile("main.dotted-2"))).toBe(true);
	});
});
