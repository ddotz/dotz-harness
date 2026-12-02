import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceTree, evidenceVerdict, featuresAt, isKind, parseFeatures, readFeatures } from "../gate/evidence.ts";
import type { Proof } from "../gate/evidence.ts";
import { edit, fixture, outcomes, put, session, touch, useGateFixtures } from "./done-gate-fixture";
import type { Fixture } from "./done-gate-fixture";

useGateFixtures();

const CLI = join(import.meta.dir, "..", "gate", "evidence.ts");
const GATE = { evidence: [{ name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" }] };
const FEATURES = [{ id: "home", paths: ["src/ui/**"], proof: "screenshot" }];
const DRIVER = [
	"#!/bin/bash",
	"set -e",
	'run=".omp/verify/runs/$1"',
	'mkdir -p "$run"',
	'if [ "$2" = text ]; then echo not an image > "$run/shot.png"; elif [ "$2" = stub ]; then printf \'\\x89PNG\\r\\n\\x1a\\n\' > "$run/shot.png"; else printf \'\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR\\x00\\x00\\x00\\x01\\x00\\x00\\x00\\x01\' > "$run/shot.png"; fi',
	'exec bun "$EVIDENCE_CLI" manifest --repo "$PWD" --feature home --driver .omp/skills/verify-app/drive.sh --command "drive.sh $1" --run "$PWD/$run" shot.png',
	"",
].join("\n");
const FILES = {
	"src/ui/Home.tsx": "export const Home = 1;\n",
	"src/lib/util.ts": "export const util = 1;\n",
	"src/lib/Other.tsx": "export const Other = 1;\n",
	"docs/b.md": "# b\n",
	".omp/verify/features.json": JSON.stringify(FEATURES),
	".omp/skills/verify-app/drive.sh": DRIVER,
};

function drive(fx: Fixture, run: string, mode = "png"): number {
	const done = spawnSync("bash", [".omp/skills/verify-app/drive.sh", run, mode], { cwd: fx.root, env: { ...process.env, EVIDENCE_CLI: CLI }, encoding: "utf8" });
	return done.status ?? -1;
}

async function editedHome(files: Record<string, string> = FILES) {
	const fx = fixture(GATE, files);
	const s = session(fx);
	await s.prompt();
	edit(fx, "src/ui/Home.tsx", "export const Home = 2;\n");
	return { fx, s };
}

describe("evidence manifest: the stop reads content, not file times", () => {
	test("a file made by echo is no evidence", async () => {
		const { fx, s } = await editedHome();
		put(fx.root, { ".omp/verify/runs/r/a.txt": "x\n" });
		touch(join(fx.root, ".omp/verify/runs/r/a.txt"), Date.now() + 60_000);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('feature "home" (screenshot): no manifest.json');
		expect(refused?.reason).toContain("src/ui/Home.tsx");
	}, 30_000);

	test("a valid manifest written by the fixture driver passes", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["pass"]);
	}, 30_000);

	test("editing the feature's files after the driver ran makes the manifest stale", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		edit(fx, "src/ui/Home.tsx", "export const Home = 3;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("stale tree");
		expect(drive(fx, "run2")).toBe(0);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("a commit, and edits outside the feature, after the driver ran keep the manifest valid", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		edit(fx, "src/lib/util.ts", "export const util = 2;\n");
		const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: fx.root, encoding: "utf8" }).status;
		expect(git("add", "src/ui/Home.tsx", "src/lib/util.ts")).toBe(0);
		expect(git("commit", "-q", "-m", "after the drive")).toBe(0);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("an artifact changed after the driver ran is a sha mismatch", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		appendFileSync(join(fx.root, ".omp/verify/runs/run1/shot.png"), "tampered");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("bad sha256");
		expect(refused?.reason).toContain(".omp/verify/runs/run1/shot.png");
	}, 30_000);

	test("a text file declared as a screenshot is refused", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1", "text")).toBe(1);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("declared screenshot but its content is not a PNG or JPEG");
	}, 30_000);

	test("an 8-byte PNG header declared as a screenshot is refused naming the artifact", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1", "stub")).toBe(1);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("shot.png is declared screenshot");
	}, 30_000);

	test("a missing artifact is named", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		writeFileSync(join(fx.root, ".omp/verify/runs/run1/manifest.json"), readFileSync(join(fx.root, ".omp/verify/runs/run1/manifest.json"), "utf8").replace("shot.png", "gone.png"));
		const refused = await s.stop();
		expect(refused?.reason).toContain("artifact .omp/verify/runs/run1/gone.png is missing");
	}, 30_000);

	test("a driver that is no verify-* script is refused", async () => {
		const { fx, s } = await editedHome();
		expect(drive(fx, "run1")).toBe(0);
		const path = join(fx.root, ".omp/verify/runs/run1/manifest.json");
		writeFileSync(path, readFileSync(path, "utf8").replace(".omp/skills/verify-app/drive.sh", "scripts/by-hand.sh"));
		expect((await s.stop())?.reason).toContain("driver must name a script under .omp/skills/verify-*/");
	}, 30_000);

	test("a changed file outside every feature and every evidence path needs no evidence", async () => {
		const fx = fixture(GATE, FILES);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/lib/util.ts", "export const util = 2;\n");
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("a changed file in an evidence path that no feature covers names the missing features.json entry", async () => {
		const fx = fixture(GATE, FILES);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/lib/Other.tsx", "export const Other = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain(".omp/verify/features.json covers: src/lib/Other.tsx");
	}, 30_000);

	test("a repo with an evidence entry and no features.json is refused naming it", async () => {
		const { ".omp/verify/features.json": _, ...without } = FILES;
		const { s } = await editedHome(without);
		expect((await s.stop())?.reason).toContain(".omp/verify/features.json covers: src/ui/Home.tsx");
	}, 30_000);

	test("a malformed features.json is refused naming the file", async () => {
		const { s } = await editedHome({ ...FILES, ".omp/verify/features.json": '[{"id":"home","paths":["src/ui/**"],"proof":"audio"}]' });
		expect((await s.stop())?.reason).toContain(".omp/verify/features.json: [0].proof must be one of");
	}, 30_000);

	test("a waiver in the evidence directory still waives, and is logged", async () => {
		const { fx, s } = await editedHome();
		touch(join(fx.root, "src/ui/Home.tsx"), Date.now() - 60_000);
		expect((await s.stop())?.decision).toBe("block");
		put(fx.root, { ".omp/verify/runs/waiver-home.md": "The surface cannot be driven here: no browser.\n" });
		touch(join(fx.root, ".omp/verify/runs/waiver-home.md"), Date.now() - 30_000);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "waived"]);
		expect(s.notices.some(notice => notice.includes("waiver") && notice.includes("waiver-home.md"))).toBe(true);
	}, 30_000);
});

describe("evidence manifest: units", () => {
	const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	const ihdr = (width: number, height: number) => [0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, width, 0, 0, 0, height];
	const png = Uint8Array.from([...header, ...ihdr(1, 1)]);
	const mp4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 1]);
	const text = new TextEncoder().encode("a log line\n");
	const jpeg = (marker: number, width: number, height: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, marker, 0, 11, 8, 0, height, 0, width, 1, 1, 0x11, 0]);
	const sqlite = Uint8Array.from([...new TextEncoder().encode("SQLite format 3"), 0, 0xff, 0xfe, 0xfd]);

	test("isKind reads magic bytes for screenshot and video and requires non-empty UTF-8 for log and db", () => {
		expect(isKind("screenshot", png)).toBe(true);
		expect(isKind("screenshot", jpeg(0xc0, 1, 1))).toBe(true);
		expect(isKind("screenshot", text)).toBe(false);
		expect(isKind("video", mp4)).toBe(true);
		expect(isKind("video", Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
		expect(isKind("video", png)).toBe(false);
		expect(isKind("log", text)).toBe(true);
		expect(isKind("db", text)).toBe(true);
		expect(isKind("log", new Uint8Array())).toBe(false);
		expect(isKind("log", Uint8Array.from([0xff, 0xfe, 0xfd]))).toBe(false);
	});

	test("a screenshot needs a PNG IHDR or a JPEG start-of-frame with nonzero dimensions", () => {
		expect(isKind("screenshot", Uint8Array.from(header))).toBe(false);
		expect(isKind("screenshot", Uint8Array.from([...header, ...ihdr(0, 1)]))).toBe(false);
		expect(isKind("screenshot", Uint8Array.from([...header, ...ihdr(1, 0)]))).toBe(false);
		expect(isKind("screenshot", Uint8Array.from([...header, 0, 0, 0, 13, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 1, 0, 0, 0, 1]))).toBe(false);
		expect(isKind("screenshot", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
		expect(isKind("screenshot", jpeg(0xc2, 3, 2))).toBe(true);
		expect(isKind("screenshot", jpeg(0xc0, 0, 1))).toBe(false);
		expect(isKind("screenshot", jpeg(0xc0, 1, 0))).toBe(false);
		expect(isKind("screenshot", jpeg(0xda, 1, 1))).toBe(false);
	});

	test("a PNG signature followed by text is not a screenshot", () => {
		expect(isKind("screenshot", Uint8Array.from([...header, ...new TextEncoder().encode("I am a text file")]))).toBe(false);
	});

	test("a db is a SQLite file or non-empty UTF-8; a log is only text", () => {
		expect(isKind("db", sqlite)).toBe(true);
		expect(isKind("log", sqlite)).toBe(false);
		expect(isKind("db", Uint8Array.from([0xff, 0xfe, 0xfd]))).toBe(false);
	});

	test("parseFeatures accepts the documented shape and rejects every other", () => {
		expect(parseFeatures(JSON.stringify([{ id: "a", paths: ["./src/**"], proof: "log" }]))).toEqual([{ id: "a", paths: ["src/**"], proof: "log" }]);
		for (const bad of ["{", "{}", '[{"id":"","paths":["a"],"proof":"log"}]', '[{"id":"a","paths":[],"proof":"log"}]', '[{"id":"a","paths":["../a"],"proof":"log"}]', '[{"id":"a","paths":["a"],"proof":"x"}]', '[{"id":"a","paths":["a"],"proof":"log","extra":1}]', '[{"id":"a","paths":["a"],"proof":"log"},{"id":"a","paths":["b"],"proof":"log"}]']) {
			expect(() => parseFeatures(bad)).toThrow();
		}
	});
});

describe("evidence manifest: the tree fingerprint", () => {
	const git = (cwd: string, ...args: string[]) => {
		const done = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
		expect(done.status).toBe(0);
	};
	const repoOf = (files: Record<string, string>) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "evtree-")));
		git(root, "init", "-q");
		mkdirSync(join(root, "src"));
		for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
		git(root, "add", "-A");
		git(root, "commit", "-qm", "base");
		return root;
	};
	const tree = (root: string) => evidenceTree(root, ["src/**"], ".omp/verify/runs");

	test("an unstaged deletion, a staged deletion and its commit give one fingerprint", () => {
		const root = repoOf({ "src/a.ts": "a", "src/b.ts": "b" });
		rmSync(join(root, "src/b.ts"));
		const unstaged = tree(root);
		git(root, "add", "-A");
		const staged = tree(root);
		git(root, "commit", "-qm", "del");
		expect(staged).toBe(unstaged);
		expect(tree(root)).toBe(unstaged);
	});

	test("a symlink to a directory, a nested repo and a dangling symlink do not throw, and a symlink counts by its link text", () => {
		const root = repoOf({ "src/a.ts": "a" });
		const before = tree(root);
		mkdirSync(join(root, "src/real"));
		writeFileSync(join(root, "src/real/y.ts"), "y");
		symlinkSync("real", join(root, "src/link"));
		mkdirSync(join(root, "src/vendor"));
		git(join(root, "src/vendor"), "init", "-q");
		writeFileSync(join(root, "src/vendor/x"), "x");
		git(join(root, "src/vendor"), "add", "x");
		git(join(root, "src/vendor"), "commit", "-qm", "i");
		symlinkSync("../nothing", join(root, "src/dangling"));
		const withLinks = tree(root);
		expect(withLinks).not.toBe(before);
		writeFileSync(join(root, "nothing"), "hi");
		expect(tree(root)).toBe(withLinks);
		rmSync(join(root, "src/dangling"));
		symlinkSync("../other", join(root, "src/dangling"));
		expect(tree(root)).not.toBe(withLinks);
	});
});

describe("evidence manifest: features.json against the session base", () => {
	const entry = { name: "ui", paths: ["src/**/*.tsx"], dir: ".omp/verify/runs" };
	const git = (cwd: string, ...args: string[]) => {
		const done = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
		expect(done.status).toBe(0);
	};
	const repoWith = (base: unknown[] | undefined) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "evbase-")));
		git(root, "init", "-q");
		mkdirSync(join(root, "src/ui"), { recursive: true });
		mkdirSync(join(root, ".omp/verify"), { recursive: true });
		writeFileSync(join(root, "src/ui/Home.tsx"), "export const Home = 1;\n");
		if (base) writeFileSync(join(root, ".omp/verify/features.json"), JSON.stringify(base));
		git(root, "add", "-A");
		git(root, "commit", "-qm", "base");
		return root;
	};
	const set = (root: string, features: unknown[]) => writeFileSync(join(root, ".omp/verify/features.json"), JSON.stringify(features));
	const lacking = (root: string) => evidenceVerdict(root, entry, ["src/ui/Home.tsx"], readFeatures(root), featuresAt(root, "HEAD")).lacking.filter(line => line.startsWith(".omp/verify/features.json weakened in this session"));
	const home = (proof: Proof, paths = ["src/ui/**"]) => ({ id: "home", paths, proof });

	test("featuresAt reads the file at a revision and is empty when it is missing there", () => {
		const root = repoWith(undefined);
		expect(featuresAt(root, "HEAD")).toEqual({ features: [] });
		set(root, [home("screenshot")]);
		git(root, "add", "-A");
		git(root, "commit", "-qm", "features");
		set(root, [home("log")]);
		expect(featuresAt(root, "HEAD").features).toEqual([home("screenshot")]);
	});

	test("lowering a feature's proof from screenshot to log is refused naming it", () => {
		const root = repoWith([home("screenshot")]);
		set(root, [home("log")]);
		expect(lacking(root)).toEqual([expect.stringContaining("weakened in this session: home")]);
	});

	test("removing a feature, or narrowing its paths, is refused", () => {
		const root = repoWith([home("screenshot")]);
		set(root, []);
		expect(lacking(root)).toEqual([expect.stringContaining("weakened in this session: home")]);
		set(root, [home("screenshot", ["src/ui/none/**"])]);
		expect(lacking(root)).toEqual([expect.stringContaining("weakened in this session: home")]);
	});

	test("a new log-only feature over changed UI files is refused; an unchanged or stronger features.json is not", () => {
		const root = repoWith([home("screenshot")]);
		set(root, [home("screenshot"), { id: "extra", paths: ["src/ui/Home.tsx"], proof: "log" }]);
		expect(lacking(root)).toEqual([expect.stringContaining("weakened in this session: extra")]);
		set(root, [home("screenshot", ["src/**"])]);
		expect(lacking(root)).toEqual([]);
		set(root, [home("screenshot")]);
		expect(lacking(root)).toEqual([]);
		expect(evidenceVerdict(root, entry, ["src/ui/Home.tsx"], readFeatures(root)).lacking.some(line => line.includes("weakened"))).toBe(false);
	});
});
