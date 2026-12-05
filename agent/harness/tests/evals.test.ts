import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractSkillReads, findSessionFile, grade, loadCases } from "../evals/run.ts";

const msg = (role: string, content: unknown[]) => JSON.stringify({ type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-11-17T01:10:40.264Z", message: { role, content } });
const call = (name: string, args: Record<string, string>) => ({ type: "toolCall", id: "toolu_1", name, arguments: args, intent: "Reading" });

const session = [
	JSON.stringify({ type: "title", v: 1, title: "", pad: "  " }),
	JSON.stringify({ type: "session", version: 3, id: "01a10000", timestamp: "2026-11-17T01:10:40.208Z", cwd: "/tmp/dv/l6" }),
	msg("user", [{ type: "text", text: "read skill://alpha/SKILL.md please" }]),
	msg("assistant", [{ type: "text", text: "I will read skill://pause" }, call("read", { path: "skill://alpha", i: "Reading router" })]),
	msg("toolResult", [{ type: "text", text: "see skill://verify" }]),
	msg("assistant", [call("read", { path: "skill://alpha/guides/babysit.md:1-40", i: "Reading guide" }), call("read", { path: "src/codec.ts", i: "Reading code" })]),
	msg("assistant", [call("bash", { command: "cat skill://alpha/SKILL.md; ls skill://principle-x/ && echo done", i: "Reading" }), call("edit", { input: "skill://never-counted", i: "Editing" })]),
].join("\n");

test("extraction keeps only skill urls named by read paths and bash commands of assistant tool calls", () => {
	expect(extractSkillReads(session)).toEqual({
		reads: ["skill://alpha", "skill://alpha/guides/babysit.md", "skill://alpha", "skill://principle-x"],
		briefs: [],
		malformed: 0,
	});
});

test("a half-written last line is counted, not fatal", () => {
	const cut = `${session}\n{"type":"message","message":{"role":"assis`;
	const out = extractSkillReads(cut);
	expect(out.malformed).toBe(1);
	expect(out.reads).toHaveLength(4);
});

test("a read of a skill file by path counts as its skill url, in call order, and other paths named skills do not", () => {
	const byPath = [
		msg("assistant", [call("read", { path: "~/.omp/agent/skills/alpha/SKILL.md:1-20", i: "Reading" })]),
		msg("assistant", [call("bash", { command: "cat .omp/skills/alpha/guides/edge-audit.md; cat skill://pbt", i: "Reading" })]),
		msg("assistant", [call("read", { path: "/Users/me/.omp/agent/skills/beta/references/spec.md", i: "Reading" })]),
		msg("assistant", [call("bash", { command: "curl https://github.com/x/skills/alpha/README.md; cat src/myskills/a.md", i: "Fetching" })]),
	].join("\n");
	expect(extractSkillReads(byPath).reads).toEqual(["skill://alpha", "skill://alpha/guides/edge-audit.md", "skill://pbt", "skill://beta/references/spec.md"]);
});

test("expectReads match exactly, in listed order; a trailing slash matches anything under it", () => {
	const reads = ["skill://alpha", "skill://alpha/guides/babysit.md"];
	expect(grade({ expectReads: ["skill://alpha", "skill://alpha/guides/"] }, reads).pass).toBe(true);
	expect(grade({ expectReads: ["skill://alpha", "skill://alpha/guides/babysit.md"] }, reads).pass).toBe(true);
	expect(grade({ expectReads: ["skill://alpha/guides/babysit.md", "skill://alpha"] }, reads)).toEqual({ pass: false, missing: ["skill://alpha"], forbidden: [] });
	expect(grade({ expectReads: ["skill://alpha"] }, ["skill://alpha/guides/babysit.md"]).missing).toEqual(["skill://alpha"]);
	expect(grade({ expectReads: ["skill://pause"] }, reads).missing).toEqual(["skill://pause"]);
});

test("forbidReads fail a run that read the skill and pass one that did not", () => {
	const forbid = { expectReads: [], forbidReads: ["skill://alpha", "skill://alpha/"] };
	expect(grade(forbid, [])).toEqual({ pass: true, missing: [], forbidden: [] });
	expect(grade(forbid, ["skill://verify"]).pass).toBe(true);
	expect(grade(forbid, ["skill://alpha"]).forbidden).toEqual(["skill://alpha"]);
	expect(grade(forbid, ["skill://alpha/guides/x.md"]).forbidden).toEqual(["skill://alpha/"]);
});

test("expectBriefs pass only when a task brief carries the skill on a Read first line", () => {
	const brief = (text: string) => msg("assistant", [{ type: "toolCall", id: "toolu_2", name: "task", arguments: { context: "# Goal\naudit slug", tasks: [{ name: "SlugInputs", task: text }] } }]);
	const handedOff = [brief("Read first: skill://pbt, then ~/.omp/agent/skills/bombadil/SKILL.md\n# Target\nsrc/slug.ts\nskill://statechart is not needed")].join("\n");
	const out = extractSkillReads(handedOff);
	expect(out).toEqual({ reads: [], briefs: ["skill://pbt", "skill://bombadil"], malformed: 0 });
	expect(grade({ expectReads: [], expectBriefs: ["skill://pbt", "skill://bombadil"] }, out.reads, out.briefs).pass).toBe(true);
	expect(grade({ expectReads: [], expectBriefs: ["skill://statechart"] }, out.reads, out.briefs).missing).toEqual(["Read first: skill://statechart"]);
	const doneByMain = [msg("assistant", [call("read", { path: "skill://pbt", i: "Reading" }), call("bash", { command: "bun probe.ts", i: "Probing" })])].join("\n");
	const solo = extractSkillReads(doneByMain);
	expect(grade({ expectReads: ["skill://pbt"], expectBriefs: ["skill://pbt"] }, solo.reads, solo.briefs)).toEqual({ pass: false, missing: ["Read first: skill://pbt"], forbidden: [] });
});

test("the session file for a run is the newest one under the scratch cwd written since the run started", () => {
	const root = mkdtempSync(join(tmpdir(), "evals-sessions-"));
	try {
		const put = (dir: string, name: string, cwd: string, mtime: number) => {
			mkdirSync(join(root, dir), { recursive: true });
			const file = join(root, dir, name);
			writeFileSync(file, `${JSON.stringify({ type: "title", v: 1, title: "" })}\n${JSON.stringify({ type: "session", version: 3, cwd })}\n`);
			utimesSync(file, mtime / 1000, mtime / 1000);
			return file;
		};
		put("--tmp-a--", "old.jsonl", "/tmp/a", 1_000_000);
		const older = put("--tmp-a--", "mid.jsonl", "/tmp/a", 2_000_000);
		const newest = put("--tmp-a--", "new.jsonl", "/tmp/a", 3_000_000);
		put("--tmp-b--", "other.jsonl", "/tmp/b", 4_000_000);
		expect(findSessionFile("/tmp/a", 1_500_000, root)).toBe(newest);
		expect(findSessionFile("/tmp/a", 3_500_000, root)).toBeUndefined();
		expect(findSessionFile("/tmp/missing", 0, root)).toBeUndefined();
		expect(older).not.toBe(newest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a session that recorded a symlinked cwd is found from the resolved scratch path", () => {
	const root = mkdtempSync(join(tmpdir(), "evals-sessions-"));
	try {
		const real = join(root, "real");
		const link = join(root, "link");
		mkdirSync(real);
		symlinkSync(real, link);
		mkdirSync(join(root, "s"));
		const file = join(root, "s", "run.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "title", v: 1, title: "" })}\n${JSON.stringify({ type: "session", version: 3, cwd: link })}\n`);
		expect(findSessionFile(realpathSync(link), 0, root)).toBe(file);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("valid organic cases load cleanly from a directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "evals-cases-"));
	try {
		writeFileSync(join(dir, "good.json"), JSON.stringify({ id: "good", prompt: "explain the parser module", setup: "none", expectReads: ["skill://alpha"], timeoutSec: 10 }));
		expect(loadCases(dir).map(c => c.id)).toEqual(["good"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a case whose prompt names an eval word is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "evals-cases-"));
	try {
		writeFileSync(join(dir, "bad.json"), JSON.stringify({ id: "bad", prompt: "run the test suite", setup: "none", expectReads: ["skill://alpha"], timeoutSec: 10 }));
		expect(() => loadCases(dir)).toThrow(/organic/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
