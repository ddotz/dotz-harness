import { describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Api } from "../gate/host.ts";
import { realStages } from "../gate/stages.ts";
import type { Stages } from "../gate/stages.ts";
import { fixture, git, put, registerWith, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true });

interface Seen {
	files: string[];
	texts: Map<string, string | null | undefined>;
}

const EXCUSE = "// workaround for the broken parser\n";
const UPSTREAM = `${EXCUSE}export function encodeId(v: string): string {\n\treturn v;\n}\nexport function decodeId(v: string): string {\n\treturn v;\n}\nexport function risky(x: any) {\n\ttry {\n\t\treturn JSON.parse(x);\n\t} catch {}\n}\n`;
const THEIRS = `${EXCUSE}export const t = 1;\n`;
const OTHER = "export const d = 1;\n";
const BUILD = JSON.stringify({ name: "scratch", private: true });
const nowSecond = (): number => Math.floor(Date.now() / 1000);
const reasonOf = (found: { reason?: string } | undefined): string => found?.reason ?? "";
const findings = (fx: Fixture) => rows(fx).flatMap(row => (row.findings ? [row.findings] : []));

function recording(wanted: readonly string[]): { seen: Seen[]; register: (pi: Api) => void } {
	const seen: Seen[] = [];
	const escape: Stages["escape"] = async input => {
		const texts = new Map<string, string | null | undefined>();
		for (const file of wanted) texts.set(file, await input.baseText?.(file));
		seen.push({ files: input.files, texts });
		return await realStages.escape(input);
	};
	return { seen, register: registerWith({ escape }) };
}

function commitAt(cwd: string, message: string, second: number): void {
	process.env.GIT_COMMITTER_DATE = `${second} +0000`;
	process.env.GIT_AUTHOR_DATE = `${second} +0000`;
	try {
		git(cwd, "commit", "-qm", message);
	} finally {
		delete process.env.GIT_COMMITTER_DATE;
		delete process.env.GIT_AUTHOR_DATE;
	}
}

function upstream(fx: Fixture, files: Record<string, string>, second: number): void {
	const remote = join(fx.base, "remote.git");
	const other = join(fx.base, "other");
	execFileSync("git", ["clone", "-q", "--bare", fx.root, remote]);
	git(fx.root, "remote", "add", "origin", remote);
	git(fx.root, "fetch", "-q", "origin");
	git(fx.root, "branch", "-q", "--set-upstream-to=origin/main", "main");
	execFileSync("git", ["clone", "-q", remote, other]);
	put(other, files);
	git(other, "add", "-A");
	commitAt(other, "upstream work", second);
	git(other, "push", "-q", "origin", "main");
}

function branch(fx: Fixture, name: string, files: Record<string, string>, second: number): void {
	git(fx.root, "checkout", "-q", "-b", name);
	put(fx.root, files);
	git(fx.root, "add", "-A");
	commitAt(fx.root, `${name} work`, second);
	git(fx.root, "checkout", "-q", "main");
}

async function bashAt(s: Session, command: string, second: number, committer?: number): Promise<void> {
	setSystemTime(new Date(second * 1000 + 500));
	if (committer !== undefined) process.env.GIT_COMMITTER_DATE = `${committer} +0000`;
	try {
		await s.bash(command);
	} finally {
		delete process.env.GIT_COMMITTER_DATE;
		setSystemTime();
	}
}

describe("done gate moves: a git command that shares its bash call with other commands moves only what an older commit brought in", () => {
	for (const command of ["git pull && bun test", "git pull 2>&1 | tail -3"]) {
		test(`${command}: the pulled text is the teammate's, in no stage's findings`, async () => {
			const fx = fixture(undefined);
			upstream(fx, { "src/c.ts": UPSTREAM }, nowSecond() - 120);
			const { seen, register } = recording(["src/c.ts"]);
			const s = session(fx, { register, ran: false });
			await s.prompt();
			await s.bash(command);
			expect(await s.stop()).toBeUndefined();
			expect(seen.at(-1)?.files).toContain("src/c.ts");
			expect(seen.at(-1)?.texts.get("src/c.ts")).toBe(UPSTREAM);
			expect(findings(fx)).toEqual([]);
		}, 60_000);
	}

	test("git checkout feature && bun install: the files of an older branch are not the session's", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "package.json": `${BUILD}\n` });
		branch(fx, "feature", { "src/branch.ts": UPSTREAM }, nowSecond() - 3600);
		put(fx.root, { "src/newer.ts": "export const n = 1;\n" });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "newer work");
		const { seen, register } = recording(["src/branch.ts", "src/newer.ts"]);
		const s = session(fx, { register, ran: false });
		await s.prompt();
		await s.bash("git checkout -q feature && bun install");
		expect(await s.stop()).toBeUndefined();
		expect(seen.at(-1)?.texts.get("src/branch.ts")).toBe(UPSTREAM);
		expect(seen.at(-1)?.texts.get("src/newer.ts")).toBeNull();
		expect(findings(fx)).toEqual([]);
	}, 60_000);

	test("git pull alone behaves as before: the pulled text moves whatever the age of its commit", async () => {
		const fx = fixture(undefined);
		upstream(fx, { "src/c.ts": UPSTREAM }, nowSecond() + 3600);
		const { seen, register } = recording(["src/c.ts"]);
		const s = session(fx, { register, ran: false });
		await s.prompt();
		await s.bash("git pull");
		expect(await s.stop()).toBeUndefined();
		expect(seen.at(-1)?.texts.get("src/c.ts")).toBe(UPSTREAM);
	}, 60_000);

	const MADE_BY_THE_CALL: [string, string, string][] = [
		["the call's commit alone", 'echo "// note" >> src/a.ts && git commit -am x', "src/a.ts:2"],
		["a commit, then git switch -c", 'echo "// note" >> src/a.ts && git commit -qam x && git switch -q -c y', "src/a.ts:2"],
		["git checkout -b, a new file and a commit", `git checkout -q -b y && printf '${EXCUSE}export const n = 1;\\n' > src/n.ts && git add -A && git commit -qm n`, "src/n.ts:1"],
	];
	for (const [name, command, where] of MADE_BY_THE_CALL) {
		test(`the comment stays refused when the call's commit is made in the second the call began in: ${name}`, async () => {
			const fx = fixture(undefined);
			const second = nowSecond();
			const s = session(fx);
			await s.prompt();
			await bashAt(s, command, second, second);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(reasonOf(refused)).toContain(where);
			expect(findings(fx)).toEqual([{ "escape:comment": 1 }]);
		}, 30_000);
	}

	test("the files of a commit the call made stay the session's in the history moves that follow it", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.bash('git switch -q -c y && echo "// note" >> src/a.ts && git commit -qam x');
		await s.bash("git switch -q main");
		await s.bash("git switch -q y");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(reasonOf(refused)).toContain("src/a.ts:2");
		expect(findings(fx)).toEqual([{ "escape:comment": 1 }]);
	}, 30_000);

	const SECONDS: [string, number, boolean][] = [
		["the second before the call began", -1, true],
		["the second the call began in", 0, false],
	];
	for (const [name, offset, moves] of SECONDS) {
		test(`a commit made in ${name} ${moves ? "qualifies" : "does not qualify"}`, async () => {
			const fx = fixture(undefined);
			const second = nowSecond();
			branch(fx, "teammate", { "src/theirs.ts": THEIRS }, second + offset);
			const { seen, register } = recording(["src/theirs.ts"]);
			const s = session(fx, { register });
			await s.prompt();
			await bashAt(s, "git merge -q teammate && bun --version", second);
			const refused = await s.stop();
			expect(seen.at(-1)?.files).toContain("src/theirs.ts");
			expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBe(moves ? THEIRS : undefined);
			expect(refused?.decision).toBe(moves ? undefined : "block");
		}, 30_000);
	}

	test("the call that appends to a pulled file leaves that file's text blamed and moves the files it left alone", async () => {
		const fx = fixture(undefined);
		const lines = UPSTREAM.split("\n").length;
		upstream(fx, { "src/c.ts": UPSTREAM, "src/d.ts": OTHER }, nowSecond() - 120);
		const { seen, register } = recording(["src/c.ts", "src/d.ts"]);
		const s = session(fx, { register, ran: false });
		await s.prompt();
		await s.bash('git pull && echo "// note" >> src/c.ts');
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(reasonOf(refused)).toContain(`src/c.ts:${lines}`);
		expect(seen.at(-1)?.texts.get("src/c.ts")).toBeUndefined();
		expect(seen.at(-1)?.texts.get("src/d.ts")).toBe(OTHER);
	}, 60_000);

	test("a file the call wrote and the pull did not bring is the session's, next to the pulled file that is not", async () => {
		const fx = fixture(undefined);
		upstream(fx, { "src/c.ts": UPSTREAM }, nowSecond() - 120);
		const { seen, register } = recording(["src/c.ts", "src/mine.ts"]);
		const s = session(fx, { register, ran: false });
		await s.prompt();
		await s.bash(`printf '${EXCUSE}export const m = 1;\\n' > src/mine.ts && git pull && bun --version`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(reasonOf(refused)).toContain("src/mine.ts:1");
		expect(reasonOf(refused)).not.toContain("src/c.ts");
		expect(seen.at(-1)?.texts.get("src/c.ts")).toBe(UPSTREAM);
		expect(seen.at(-1)?.texts.get("src/mine.ts")).toBeUndefined();
	}, 60_000);

	test("a file the session wrote with an edit tool keeps its base text: the older commit's version does not move it", async () => {
		const fx = fixture(undefined);
		branch(fx, "teammate", { "src/theirs.ts": THEIRS }, nowSecond() - 120);
		const { seen, register } = recording(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/theirs.ts", "export const mine = 1;\n");
		await s.bash("git add -A && git stash -q");
		await s.bash("git merge -q teammate && bun --version");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBeUndefined();
	}, 30_000);

	test("a call that leaves HEAD where it was moves nothing: the user's stash popped next to another command is judged", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// user's note\nexport const a = 1;\n" });
		git(fx.root, "stash", "-q");
		const { seen, register } = recording(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		await s.bash("git stash pop -q && bun --version");
		await s.stop();
		expect(seen.at(-1)?.files).toContain("src/a.ts");
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBeUndefined();
	}, 30_000);
});
