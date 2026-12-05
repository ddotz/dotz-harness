import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { registerDoneGate } from "../../extensions/done-gate";
import type { Api } from "../gate/host.ts";
import { realStages } from "../gate/stages.ts";
import type { Stages } from "../gate/stages.ts";
import { movesBase, movesHistory } from "../gate/tool-paths.ts";
import { NOTHING_FOUND, commitGate, countCommand, fixture, git, put, rows, runs, session, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true });

interface Seen {
	repo: string;
	base: string;
	files: string[];
	texts: Map<string, string | null | undefined>;
}

function capturing(wanted: readonly string[]): { seen: Seen[]; register: (pi: Api) => void } {
	const seen: Seen[] = [];
	const escape: Stages["escape"] = async input => {
		const texts = new Map<string, string | null | undefined>();
		for (const file of wanted) texts.set(file, await input.baseText?.(file));
		seen.push({ repo: input.repo, base: input.base, files: input.files, texts });
		return NOTHING_FOUND;
	};
	return { seen, register: pi => void registerDoneGate(pi, { ...realStages, escape }) };
}

const THEIRS = "// the teammate's own explanation\nexport const t = 1;\n";
const EXCUSE = "// workaround for the broken parser\nexport const a = 2;\n";
const HEAD = (fx: Fixture) => git(fx.root, "rev-parse", "HEAD").trim();

function withTeammate(fx: Fixture): void {
	git(fx.root, "checkout", "-q", "-b", "teammate");
	put(fx.root, { "src/theirs.ts": THEIRS });
	git(fx.root, "add", "-A");
	git(fx.root, "commit", "-qm", "teammate work");
	git(fx.root, "checkout", "-q", "main");
}

function withTeammateAt(fx: Fixture, committed: number): void {
	process.env.GIT_COMMITTER_DATE = `${committed} +0000`;
	process.env.GIT_AUTHOR_DATE = `${committed} +0000`;
	try {
		withTeammate(fx);
	} finally {
		delete process.env.GIT_COMMITTER_DATE;
		delete process.env.GIT_AUTHOR_DATE;
	}
}

describe("done gate base text: what the stop passes as the base text of a file", () => {
	test("a file that was clean at the run start has no saved text: the escape stage diffs it against the base commit", async () => {
		const fx = fixture(undefined);
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(seen.at(-1)?.base).toBe(HEAD(fx));
		expect(seen.at(-1)?.files).toEqual(["src/a.ts"]);
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBeUndefined();
	}, 30_000);

	test("(I-F19) the user's uncommitted text of a file is its base text, whatever the session does to the file", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// a user note\nexport const a = 1;\n" });
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/a.ts", "// a user note\nexport const a = 2;\n");
		await s.editFile("src/a.ts", "// a user note\nexport const a = 3;\n");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// a user note\nexport const a = 1;\n");
	}, 30_000);

	test("(I-F19) an untracked file is saved, a deleted one is null, and one over 1 MiB is unknown", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "src/gone.ts": "export const gone = 1;\n", "src/big.ts": "export const big = 1;\n" });
		put(fx.root, { "src/user.ts": "// user's own\nexport const u = 1;\n", "src/big.ts": `export const big = "${"x".repeat(1024 * 1024)}";\n` });
		rmSync(join(fx.root, "src/gone.ts"));
		const { seen, register } = capturing(["src/user.ts", "src/gone.ts", "src/big.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/user.ts", "// user's own\nexport const u = 2;\n");
		await s.editFile("src/gone.ts", "export const gone = 2;\n");
		await s.editFile("src/big.ts", "export const big = 2;\n");
		await s.stop();
		const texts = seen.at(-1)?.texts;
		expect(texts?.get("src/user.ts")).toBe("// user's own\nexport const u = 1;\n");
		expect(texts?.get("src/gone.ts")).toBeNull();
		expect(texts?.get("src/big.ts")).toBeUndefined();
	}, 30_000);

	test("(I-F19) the text a dirty file held is kept when the session commits the user's work: git commit does not move the base", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// the user's explanation of why a is 2\nexport const a = 2;\n" });
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.bash('git commit -qam "update a"');
		await s.stop();
		expect(seen.at(-1)?.files).toEqual(["src/a.ts"]);
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// the user's explanation of why a is 2\nexport const a = 2;\n");
	}, 30_000);

	test("(I-F19) in a repo without commits the user's files are the base: the first commit does not blame them", async () => {
		const fx = fixture(undefined);
		const bare = join(fx.base, "bare");
		mkdirSync(bare);
		git(bare, "init", "-q", "-b", "main");
		put(bare, { "src/a.ts": "// existing explanation by the user\nexport const a = 1;\n" });
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register, cwd: bare });
		await s.prompt();
		await s.bash("git add -A && git commit -qm init");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// existing explanation by the user\nexport const a = 1;\n");
	}, 30_000);

	test("(I-F19) staged work of the user is saved at the run start too", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// user's explanation\nexport const a = 2;\n" });
		git(fx.root, "add", "-A");
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.bash('git commit -qm "update a"');
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// user's explanation\nexport const a = 2;\n");
	}, 30_000);

	test("the saved texts live under the state dir while the run lasts and are removed when it ends", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// a user note\nexport const a = 1;\n" });
		const root = join(fx.base, "state", "base");
		const s = session(fx);
		await s.prompt();
		const during = readdirSync(root).flatMap(run => readdirSync(join(root, run)));
		expect(during).toHaveLength(1);
		await s.editFile("docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(readdirSync(root)).toEqual([]);
	}, 30_000);

	test("a run starting removes the saved texts of runs that ended without cleaning up, a day old or older, and keeps newer ones", async () => {
		const fx = fixture(undefined);
		const root = join(fx.base, "state", "base");
		for (const run of ["stale", "recent"]) mkdirSync(join(root, run), { recursive: true });
		const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
		utimesSync(join(root, "stale"), twoDaysAgo, twoDaysAgo);
		const s = session(fx);
		await s.prompt();
		expect(readdirSync(root)).toEqual(["recent"]);
	}, 30_000);

	test("the main session's edit feedback measures a dirty file against its text at the run start", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// a user note\nexport const a = 1;\n" });
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/a.ts", "// a user note\nexport const a = 2;\n");
		expect(seen).toHaveLength(1);
		expect(seen[0].texts.get("src/a.ts")).toBe("// a user note\nexport const a = 1;\n");
	}, 30_000);
});

describe("done gate base text: a history-moving git command moves the base of the files it brings in", () => {
	const bringers: [string, string][] = [
		["git merge (fast-forward)", "git merge -q teammate"],
		["git merge --no-ff", "git merge -q --no-ff -m merge teammate"],
		["git cherry-pick", "git cherry-pick teammate"],
		["git checkout of the teammate's branch", "git checkout -q teammate"],
		["git switch", "git switch -q teammate"],
		["git checkout <branch> -- <file>", "git checkout teammate -- src/theirs.ts"],
		["git restore --source", "git restore --source teammate -- src/theirs.ts"],
		["git rebase and git merge", "git checkout -q teammate && git rebase -q main && git checkout -q main && git merge -q teammate"],
		["git reset --hard to the teammate's commit", "git reset -q --hard teammate"],
		["git -C <repo> merge", "git -C . merge -q teammate"],
		["a sudo-less env prefix", "GIT_TRACE=0 git merge -q teammate"],
	];
	for (const [name, command] of bringers) {
		test(`(I-F19) ${name} brings in a file the session never touched: its base text is what the command left`, async () => {
			const fx = fixture(undefined);
			withTeammate(fx);
			const { seen, register } = capturing(["src/theirs.ts"]);
			const s = session(fx, { register });
			await s.prompt();
			await s.editFile("docs/b.md", "doc edit by the agent\n");
			await s.bash(command);
			await s.stop();
			expect(seen.at(-1)?.files).toContain("src/theirs.ts");
			expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBe(THEIRS);
		}, 30_000);
	}

	test("(I-F19) git revert of a commit that deleted a comment restores it into a file the session never touched: that is its base text", async () => {
		const fx = fixture(undefined, { "src/a.ts": "// old explanation\nexport const a = 1;\n", "docs/b.md": "# b\n" });
		put(fx.root, { "src/a.ts": "export const a = 1;\n" });
		git(fx.root, "commit", "-qam", "drop comment");
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.bash("git revert --no-edit HEAD");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// old explanation\nexport const a = 1;\n");
	}, 30_000);

	test("(I-F19) the user's older stash popped into a file the session never touched: that file's base text is the popped content", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// user's note\nexport const a = 1;\n" });
		git(fx.root, "stash", "-q");
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		await s.bash("git stash pop -q");
		await s.stop();
		expect(seen.at(-1)?.files).toContain("src/a.ts");
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// user's note\nexport const a = 1;\n");
	}, 30_000);

	test("a base moved by one command moves again with the next: a merge and then a switch back leave the file as the second command left it", async () => {
		const fx = fixture(undefined);
		withTeammate(fx);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		await s.bash("git checkout -q teammate");
		await s.bash("git checkout -q main");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBeNull();
	}, 30_000);

	test("declared checks still see the files such a command changed as changed", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "count", command: countCommand(fx), paths: ["src/**"] }] });
		withTeammate(fx);
		const { register } = capturing([]);
		const s = session(fx, { register });
		await s.prompt();
		await s.bash("git merge -q teammate");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
	}, 30_000);
});

describe("done gate base text: what the session changed keeps its base text", () => {
	const launders: [string, (s: Session) => Promise<void>][] = [
		["git switch -c x", async s => void (await s.bash("git switch -q -c x"))],
		["git checkout -b x", async s => void (await s.bash("git checkout -q -b x"))],
		["git reset", async s => void (await s.bash("git reset -q"))],
		["git stash and git stash pop in one call", async s => void (await s.bash("git stash -q && git stash pop -q"))],
		[
			"git stash in one call and git stash pop in the next",
			async s => {
				await s.bash("git stash -q");
				await s.bash("git stash pop -q");
			},
		],
		[
			"a commit followed by git reset --soft HEAD~1",
			async s => {
				await s.bash("git commit -qam wip");
				await s.bash("git reset -q --soft HEAD~1");
			},
		],
		[
			"a commit, then git switch other in one call and git switch - in the next",
			async s => {
				await s.bash("git commit -qam wip");
				await s.bash("git switch -q other");
				await s.bash("git switch -q -");
			},
		],
		[
			"a commit, git switch other and git switch - with a merge of the other branch between",
			async s => {
				await s.bash("git commit -qam wip");
				await s.bash("git switch -q other");
				await s.bash("git switch -q -");
				await s.bash("git merge -q other");
			},
		],
	];
	for (const [name, run] of launders) {
		test(`(I-F19) a comment the session added stays blamed on it after ${name}`, async () => {
			const fx = fixture(undefined);
			git(fx.root, "branch", "other");
			const { seen, register } = capturing(["src/a.ts"]);
			const s = session(fx, { register });
			await s.prompt();
			await s.editFile("src/a.ts", EXCUSE);
			await run(s);
			await s.stop();
			expect(seen.at(-1)?.files).toContain("src/a.ts");
			expect(seen.at(-1)?.texts.get("src/a.ts")).toBeUndefined();
		}, 30_000);

		test(`(I-F19) a comment added by a bash command stays blamed on the session after ${name}`, async () => {
			const fx = fixture(undefined);
			git(fx.root, "branch", "other");
			const { seen, register } = capturing(["src/a.ts"]);
			const s = session(fx, { register });
			await s.prompt();
			await s.bash("printf '// workaround for the broken parser\\nexport const a = 2;\\n' > src/a.ts");
			await run(s);
			await s.stop();
			expect(seen.at(-1)?.texts.get("src/a.ts")).toBeUndefined();
		}, 30_000);
	}

	test("a file the user had dirty at the run start keeps that text when the session changes it and a command moves history", async () => {
		const fx = fixture(undefined);
		put(fx.root, { "src/a.ts": "// a user note\nexport const a = 1;\n" });
		const { seen, register } = capturing(["src/a.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/a.ts", "// a user note\nexport const a = 2;\n");
		await s.bash("git stash -q");
		await s.bash("git stash pop -q");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/a.ts")).toBe("// a user note\nexport const a = 1;\n");
	}, 30_000);

	test("a file the session wrote and the command then rewrote by bringing in another version keeps its base", async () => {
		const fx = fixture(undefined);
		withTeammate(fx);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("src/theirs.ts", "export const mine = 1;\n");
		await s.bash("git add -A && git stash -q");
		await s.bash("git merge -q teammate");
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBeUndefined();
	}, 30_000);

	test("git commit and git apply are not history-moving: a file they bring in keeps the base commit as its base", async () => {
		const fx = fixture(undefined);
		const patch = join(fx.base, "p.patch");
		put(fx.base, { "p.patch": "" });
		const other = join(fx.base, "scratch");
		mkdirSync(other);
		git(other, "init", "-q", "-b", "main");
		put(other, { "src/theirs.ts": "export const t = 0;\n" });
		git(other, "add", "-A");
		git(other, "commit", "-qm", "base");
		put(other, { "src/theirs.ts": THEIRS });
		put(fx.base, { "p.patch": git(other, "diff") });
		expect(patch.length).toBeGreaterThan(0);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.bash(`mkdir -p src && printf 'export const t = 0;\\n' > src/theirs.ts && git add src/theirs.ts && git commit -qm base && git apply ${patch}`);
		await s.stop();
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBeUndefined();
	}, 30_000);
});

describe("done gate base text: a comment written in the same bash call as a history-moving git command", () => {
	const SAME_CALL = "printf '// workaround for the broken parser\\nexport const a = 2;\\n' > src/a.ts";
	const commands: [string, string][] = [
		["git stash && git stash pop", `${SAME_CALL} && git stash -q && git stash pop -q`],
		["git switch -c x", `${SAME_CALL} && git switch -q -c x`],
		["git reset --soft HEAD~1 after git commit", `${SAME_CALL} && git commit -qam wip && git reset -q --soft HEAD~1`],
	];
	for (const [name, command] of commands) {
		test(`stays refused with ${name}`, async () => {
			const fx = fixture(undefined);
			const s = session(fx);
			await s.prompt();
			await s.bash(command);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain("src/a.ts:1");
			expect(rows(fx)[0].findings).toEqual({ "escape:comment": 1 });
		}, 30_000);
	}

	test("a call that is only a directory change and a git command still moves the base: the teammate's untouched file is not blamed", async () => {
		const fx = fixture(undefined);
		withTeammate(fx);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		await s.bash(`cd ${fx.root} && git merge -q teammate`);
		await s.stop();
		expect(seen.at(-1)?.files).toContain("src/theirs.ts");
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBe(THEIRS);
	}, 30_000);

	test("a repo the call itself removed is skipped: the stop records no error for it", async () => {
		const fx = fixture(undefined);
		const scratch = sibling(fx, "scratch", undefined);
		withTeammate(fx);
		const s = session(fx);
		await s.prompt();
		await s.bash(`git -C ${scratch} status`);
		await s.bash(`rm -rf ${scratch} && git merge -q teammate`);
		await s.stop();
		expect(rows(fx)).toHaveLength(1);
		expect(rows(fx)[0].error).toBeUndefined();
	}, 30_000);

	test("a call that mixes a merge with another command moves the base of what an older commit brings in: the teammate's lines are not the session's", async () => {
		const fx = fixture(undefined);
		withTeammateAt(fx, Math.floor(Date.now() / 1000) - 120);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		await s.bash("echo merging && git merge -q teammate");
		await s.stop();
		expect(seen.at(-1)?.files).toContain("src/theirs.ts");
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBe(THEIRS);
	}, 30_000);

	test("a call that mixes a merge with another command moves nothing when the commit it brings in was made in the second the call began in: the file is the session's", async () => {
		const fx = fixture(undefined);
		const second = Math.floor(Date.now() / 1000);
		withTeammateAt(fx, second);
		const { seen, register } = capturing(["src/theirs.ts"]);
		const s = session(fx, { register });
		await s.prompt();
		await s.editFile("docs/b.md", "doc edit by the agent\n");
		setSystemTime(new Date(second * 1000 + 500));
		try {
			await s.bash("echo merging && git merge -q teammate");
		} finally {
			setSystemTime();
		}
		await s.stop();
		expect(seen.at(-1)?.files).toContain("src/theirs.ts");
		expect(seen.at(-1)?.texts.get("src/theirs.ts")).toBeUndefined();
	}, 30_000);
});

describe("done gate base text: which bash commands move history", () => {
	const moving = [
		"git merge teammate",
		"git pull",
		"git pull --rebase origin main",
		"git rebase main",
		"git rebase -i HEAD~3",
		"git cherry-pick abc123",
		"git checkout main",
		"git checkout -b feat",
		"git checkout -- src/a.ts",
		"git switch other",
		"git switch -c feat",
		"git restore src/a.ts",
		"git stash",
		"git stash pop",
		"git stash apply stash@{1}",
		"git revert HEAD",
		"git reset --hard HEAD~1",
		"git reset --soft HEAD~1",
		"cd repo && git merge teammate",
		"git status && git reset",
		"true; git restore f",
		"false || git checkout main",
		"git diff | cat; git switch -",
		"(git stash; git stash pop)",
		"{ git stash; }",
		"$(git merge x)",
		"if git merge x; then echo ok; fi",
		"GIT_TRACE=1 git merge x",
		"env GIT_TRACE=1 git merge x",
		"env -u HOME git merge x",
		"command git merge x",
		"sudo -u builder git reset --hard",
		"timeout 20 git pull",
		"nice -n 5 git rebase main",
		"/usr/bin/git merge x",
		"git -C ../other merge x",
		"git -c user.name=x -c user.email=x@x rebase main",
		"git --no-pager stash pop",
		"git --git-dir=.git --work-tree=. checkout main",
		"bash -c 'git switch -c x'",
		'sh -c "cd sub && git reset --hard"',
		"bash -lc 'git merge x'",
		"git commit -am x && git reset --soft HEAD~1",
		"echo done\ngit merge x",
		"git merge x # then more",
		"git \\\n  merge x",
	];
	for (const command of moving) {
		test(`${JSON.stringify(command)} moves history`, () => {
			expect(movesHistory(command)).toBe(true);
		});
	}

	const staying = [
		"git commit -am x",
		"git commit -m 'merge theirs'",
		"git apply p.patch",
		"git apply --3way p.patch",
		"git am < p.mbox",
		"git status",
		"git diff HEAD~1",
		"git log --oneline merge",
		"git push origin main",
		"git branch -d x",
		"git add -A",
		"git tag v1",
		"git fetch origin",
		"git show HEAD:src/a.ts",
		"echo git merge x",
		"echo 'git reset --hard'",
		'echo "run git checkout main"',
		"printf 'git stash\\n' > notes.txt",
		"grep -rn 'git switch' docs/",
		"cat <<'EOF' > README.md\ngit merge main\ngit reset --hard\nEOF",
		"cat <<EOF\ngit checkout x\nEOF\ngit status",
		"cat <<-EOF\n\tgit restore x\n\tEOF",
		"# git merge x",
		"ls git-merge",
		"mygit merge x",
		"git",
		"",
		"sed -i 's/git merge/git rebase/' README.md",
		"bash -c 'git status'",
	];
	for (const command of staying) {
		test(`${JSON.stringify(command)} does not move history`, () => {
			expect(movesHistory(command)).toBe(false);
		});
	}
});

describe("done gate base text: which bash commands move base texts", () => {
	const alone = [
		"git merge teammate",
		"cd repo && git merge teammate",
		"pushd repo; git stash; git stash pop; popd",
		"git stash && git stash pop",
		"git commit -am x && git reset --soft HEAD~1",
		"git merge x > /dev/null 2>&1",
		"git merge x 2>&1",
		"git -C ../other merge x",
		"bash -c 'cd sub && git reset --hard'",
		"GIT_TRACE=1 git merge x",
		"if git merge x; then git status; fi",
	];
	for (const command of alone) {
		test(`${JSON.stringify(command)} moves base texts`, () => {
			expect(movesBase(command)).toBe(true);
		});
	}

	const mixed = [
		"echo '// x' >> src/a.ts && git stash && git stash pop",
		"printf x > src/a.ts && git switch -c x",
		"echo x >> src/a.ts; git commit -am x && git reset --soft HEAD~1",
		"git merge x && echo done",
		"git merge x && npm test",
		"git merge x > src/a.ts",
		"git log --format=%s>>src/a.ts; git stash",
		"git stash; sed -i 's/a/b/' src/a.ts",
		"git merge x | tee out.txt",
		"bash -c 'echo x > a.ts && git stash'",
		"if git merge x; then echo ok; fi",
		"git status",
		"cd repo",
	];
	for (const command of mixed) {
		test(`${JSON.stringify(command)} moves nothing`, () => {
			expect(movesBase(command)).toBe(false);
		});
	}
});
