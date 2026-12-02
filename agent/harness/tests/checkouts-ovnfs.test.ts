import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drop, removeCheckout, snap, snapshots } from "../checkouts/ovnfs.ts";

setDefaultTimeout(30_000);

const FIXTURES = join(import.meta.dir, "fixtures", "ovnfs");
const FAKE_SCRIPT = [
	"#!/bin/sh",
	'printf "%s\\n" "$*" >> "$FAKE_OVNFS_DIR/calls.log"',
	'cat "$FAKE_OVNFS_DIR/stdout"',
	'cat "$FAKE_OVNFS_DIR/stderr" >&2',
	'exit "$(cat "$FAKE_OVNFS_DIR/exit")"',
	"",
].join("\n");

interface Recorded {
	readonly argv: readonly string[];
	readonly exit: number;
	readonly stdout: string;
	readonly stderr: string;
}

const fixture = (name: string): Recorded => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Recorded;

let root = "";
let fakeDir = "";
const originalPath = process.env.PATH;
const originalFake = process.env.FAKE_OVNFS_DIR;

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "checkouts-ovnfs-")));
	fakeDir = join(root, "fake");
	const bin = join(root, "bin");
	mkdirSync(fakeDir);
	mkdirSync(bin);
	writeFileSync(join(bin, "ovnfs"), FAKE_SCRIPT);
	chmodSync(join(bin, "ovnfs"), 0o755);
	process.env.PATH = `${bin}:${originalPath}`;
	process.env.FAKE_OVNFS_DIR = fakeDir;
});

afterAll(() => {
	process.env.PATH = originalPath;
	if (originalFake === undefined) delete process.env.FAKE_OVNFS_DIR;
	else process.env.FAKE_OVNFS_DIR = originalFake;
	rmSync(root, { recursive: true, force: true });
});

function replyWith(name: string): void {
	const recorded = fixture(name);
	writeFileSync(join(fakeDir, "stdout"), recorded.stdout);
	writeFileSync(join(fakeDir, "stderr"), recorded.stderr);
	writeFileSync(join(fakeDir, "exit"), String(recorded.exit));
	rmSync(join(fakeDir, "calls.log"), { force: true });
}

function calls(): string[] {
	try {
		return readFileSync(join(fakeDir, "calls.log"), "utf8").trim().split("\n");
	} catch {
		return [];
	}
}

beforeEach(() => replyWith("snap-missing"));

describe("snapshots over recorded output", () => {
	test("snap passes the name, the label and --json and returns the snapshot id", async () => {
		replyWith("snap");
		expect(await snap("lfx-1", "main-checkout recreate")).toEqual({ ok: true, value: "s82" });
		expect(calls()).toEqual(["snap lfx-1 -m main-checkout recreate --json"]);
	});

	test("a snapshot ovnfs refuses to take, or answers without an id, is a value with the reason", async () => {
		replyWith("snap-missing");
		expect(await snap("nosuch", "main-checkout recreate")).toEqual({ ok: false, why: expect.stringContaining("no checkout nosuch") });
		writeFileSync(join(fakeDir, "exit"), "0");
		writeFileSync(join(fakeDir, "stdout"), '{"snapshot":{}}');
		expect((await snap("lfx-1", "x")).ok).toBe(false);
		writeFileSync(join(fakeDir, "stdout"), "s82\n");
		expect((await snap("lfx-1", "x")).ok).toBe(false);
	});

	test("drop passes the id, and ovnfs's refusal is the reason", async () => {
		replyWith("drop");
		expect(await drop("s82")).toEqual({ ok: true, value: undefined });
		expect(calls()).toEqual(["drop s82"]);
		replyWith("drop-missing");
		expect(await drop("s999")).toEqual({ ok: false, why: expect.stringContaining("no snapshot s999") });
	});

	test("a name or id that could be read as a flag never reaches ovnfs", async () => {
		replyWith("snap");
		expect((await snap("--force", "x")).ok).toBe(false);
		expect((await drop("--all")).ok).toBe(false);
		expect((await drop("s82 s83")).ok).toBe(false);
		expect(calls()).toEqual([]);
	});

	test("rm with sticky snapshots carries the flag before the name, never --force; without the option it is the plain rm", async () => {
		replyWith("rm-sticky");
		expect(await removeCheckout("lfx-1", { stickySnapshots: true })).toEqual({ ok: true, value: undefined });
		expect(await removeCheckout("lfx-1")).toEqual({ ok: true, value: undefined });
		expect(calls()).toEqual(["rm --sticky-snapshots lfx-1", "rm lfx-1"]);
	});

	test("the snapshots of a listing carry id, checkout, label, creation time and orphan flag", async () => {
		replyWith("ls-snapshots");
		expect(await snapshots()).toEqual({
			ok: true,
			value: [
				{ id: "s11", checkout: "omp-breakreviewer-1d78d6", label: undefined, created: Date.UTC(2026, 10, 23, 6, 43, 7, 341), orphan: false },
				{ id: "s82", checkout: "lfx-1", label: "main-checkout recreate", created: Date.UTC(2026, 10, 23, 9, 11, 9, 660), orphan: true },
			],
		});
		expect(calls()).toEqual(["ls --json"]);
	});

	test("a failing or malformed listing is a value, not a throw", async () => {
		writeFileSync(join(fakeDir, "stdout"), "");
		writeFileSync(join(fakeDir, "stderr"), "daemon down");
		writeFileSync(join(fakeDir, "exit"), "1");
		expect(await snapshots()).toEqual({ ok: false, why: expect.stringContaining("daemon down") });
		writeFileSync(join(fakeDir, "exit"), "0");
		writeFileSync(join(fakeDir, "stdout"), "not json");
		expect((await snapshots()).ok).toBe(false);
		writeFileSync(join(fakeDir, "stdout"), '{"checkouts":[]}');
		expect((await snapshots()).ok).toBe(false);
		writeFileSync(join(fakeDir, "stdout"), '{"checkouts":[],"snapshots":[]}');
		expect(await snapshots()).toEqual({ ok: true, value: [] });
	});
});
