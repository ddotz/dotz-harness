import { describe, expect, test } from "bun:test";
import { skillFilesRead, skillsRead } from "../gate/tool-paths.ts";
import { replyText } from "../gate/util.ts";

describe("skillFilesRead: which skill files a call reads", () => {
	const read = (path: string) => skillFilesRead("read", { path });
	const bash = (command: string) => skillFilesRead("bash", { command });

	test("a skill:// URL keeps its sub-path and drops the read selector", () => {
		expect(read("skill://alpha/guides/feature.md:10-20")).toEqual(["alpha/guides/feature.md"]);
		expect(read("skill://alpha/guides/feature.md:raw")).toEqual(["alpha/guides/feature.md"]);
		expect(read("skill://alpha")).toEqual(["alpha"]);
		expect(read("skill://alpha/")).toEqual(["alpha"]);
		expect(read("skill://alpha/SKILL.md")).toEqual(["alpha"]);
	});

	test("a filesystem path of a skill file names the skill, or the skill and the sub-path", () => {
		expect(read("~/.omp/agent/skills/principle-x/SKILL.md:1-40")).toEqual(["principle-x"]);
		expect(read("/Users/me/.omp/agent/skills/alpha/guides/audit.md")).toEqual(["alpha/guides/audit.md"]);
		expect(read("agent/skills/kami/references/a.md:1-9")).toEqual(["kami/references/a.md"]);
		expect(read("agent/skills/principle-x")).toEqual([]);
		expect(read("agent/myskills/principle-x/SKILL.md")).toEqual([]);
		expect(read("src/a.ts")).toEqual([]);
	});

	test("a bash command reads a skill file only through a reader of the file", () => {
		expect(bash("cat skill://alpha/guides/feature.md")).toEqual(["alpha/guides/feature.md"]);
		expect(bash("bash -c 'head -n 5 ~/.omp/agent/skills/kami/references/a.md'")).toEqual(["kami/references/a.md"]);
		expect(bash("sed -n 1,9p skill://verify/SKILL.md")).toEqual(["verify"]);
		expect(bash("curl https://example.com/skills/alpha/guides/feature.md")).toEqual([]);
		expect(bash("echo skill://alpha/guides/feature.md")).toEqual([]);
		expect(skillFilesRead("edit", { path: "skill://alpha/guides/feature.md" })).toEqual([]);
	});

	test("skillsRead is the first segment of each reference", () => {
		expect(skillsRead("read", { path: "skill://alpha/guides/feature.md:10-20" })).toEqual(["alpha"]);
		expect(skillsRead("bash", { command: "cat skill://alpha/guides/a.md skill://kami" })).toEqual(["alpha", "kami"]);
	});
});

describe("skillsRead: which calls read a skill", () => {
	const files = (path: string) => skillsRead("read", { path });
	const bash = (command: string) => skillsRead("bash", { command });

	test("a read names the skill through a URL or the path of a file of the skill", () => {
		expect(files("skill://principle-x")).toEqual(["principle-x"]);
		expect(files("/Users/me/.omp/agent/skills/principle-x/SKILL.md")).toEqual(["principle-x"]);
		expect(files("agent/skills/principle-x/SKILL.md:1-9")).toEqual(["principle-x"]);
		expect(files("agent/skills/principle-x")).toEqual([]);
		expect(files("agent/myskills/principle-x/SKILL.md")).toEqual([]);
		expect(skillsRead("edit", { path: "skill://principle-x" })).toEqual([]);
		expect(skillsRead("read", {})).toEqual([]);
	});

	test("a bash command reads a skill only through a reader of the file, not a search, echo, listing, edit or comment", () => {
		expect(bash("cd /r && cat skill://principle-x | head")).toEqual(["principle-x"]);
		expect(bash("less skill://principle-x; bat skill://principle-y")).toEqual(["principle-x", "principle-y"]);
		expect(bash("grep rule skill://principle-x file")).toEqual([]);
		expect(bash("echo skill://principle-x")).toEqual([]);
		expect(bash("ls skill://principle-x/")).toEqual([]);
		expect(bash("sed -i s/a/b/ skill://principle-x")).toEqual([]);
		expect(bash("cat file # skill://principle-x")).toEqual([]);
		expect(bash("rg principle-x ~/.omp/agent/skills/principle-y/SKILL.md")).toEqual([]);
	});
});

test("replyText joins the text blocks and ignores every other block and malformed content", () => {
	const text = (value: string) => ({ type: "text", text: value });
	expect(replyText([text("one"), { type: "thinking", thinking: "x" }, text("two"), { type: "toolCall", id: "t", name: "read", arguments: {} }])).toBe("one\ntwo");
	expect(replyText([null, "x", { type: "text" }, { type: "text", text: 3 }, text("kept")])).toBe("kept");
	expect(replyText(undefined)).toBe("");
	expect(replyText({ type: "text", text: "x" })).toBe("");
});
