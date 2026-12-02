import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

const AGENT = join(import.meta.dir, "..", "..");
const SKILLS = join(AGENT, "skills");

const SINGLE_INBOUND_ALLOWLIST = ["automate-me", "retro", "ketchup-video", "bro", "in-your-own-words", "sharpen"];
const RULE_BODY_BUDGET = 2400;
const ULW_BUDGET = 10622;
const ROUTINES_BUDGET = 1501;
const ALWAYS_ON_BUDGET = { "RULES.md": 2501, "AGENTS.md": 3639 };

const walk = (dir: string, accept: (name: string) => boolean): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(path, accept);
		return accept(entry.name) ? [path] : [];
	});

const direct = (dir: string, ext: string): string[] =>
	readdirSync(dir)
		.filter(name => name.endsWith(ext))
		.map(name => join(dir, name));

const skillNames = readdirSync(SKILLS)
	.filter(name => statSync(join(SKILLS, name)).isDirectory())
	.sort();

const corpus = [
	...walk(SKILLS, name => name.endsWith(".md")),
	...direct(join(AGENT, "rules"), ".md"),
	join(AGENT, "RULES.md"),
	join(AGENT, "AGENTS.md"),
	...direct(join(AGENT, "agents"), ".md"),
	...direct(join(AGENT, "extensions"), ".ts"),
].filter(file => existsSync(file));

const text = new Map(corpus.map(file => [file, readFileSync(file, "utf8")]));
const rel = (file: string) => relative(AGENT, file);

interface Ref {
	file: string;
	line: number;
	target: string;
	name: string;
	path: string;
}

const refs: Ref[] = [];
for (const [file, body] of text)
	body.split("\n").forEach((line, index) => {
		for (const match of line.matchAll(/skill:\/\/([^\s`"')]+)/g)) {
			const target = match[1].replace(/:.*$/, "").replace(/[.,;\]]+$/, "");
			if (target === "" || /[<*]/.test(target)) continue;
			const slash = target.indexOf("/");
			refs.push({ file, line: index + 1, target, name: slash < 0 ? target : target.slice(0, slash), path: slash < 0 ? "" : target.slice(slash + 1) });
		}
	});

const inside = (file: string, skill: string) => file.startsWith(join(SKILLS, skill) + "/");

describe("skills graph", () => {
	test("REQ1: every skill:// reference names a skill directory with SKILL.md and an existing path", () => {
		const broken = refs.flatMap(ref => {
			const root = join(SKILLS, ref.name);
			if (!existsSync(join(root, "SKILL.md"))) return [`${rel(ref.file)}:${ref.line} skill://${ref.target}: no skill "${ref.name}" with SKILL.md`];
			if (ref.path === "") return [];
			const full = join(root, ref.path);
			if (!existsSync(full)) return [`${rel(ref.file)}:${ref.line} skill://${ref.target}: path does not exist`];
			if (ref.path.endsWith("/") && !statSync(full).isDirectory()) return [`${rel(ref.file)}:${ref.line} skill://${ref.target}: trailing slash but not a directory`];
			return [];
		});
		expect(broken).toEqual([]);
	});

	test("REQ2a: ulw section 3 lists exactly the files in playbooks/", () => {
		const body = text.get(join(SKILLS, "ulw", "SKILL.md")) ?? "";
		const start = body.search(/^## 3\./m);
		expect(start).toBeGreaterThanOrEqual(0);
		const rest = body.slice(start).split("\n").slice(1);
		const end = rest.findIndex(line => line.startsWith("## "));
		const listed = (end < 0 ? rest : rest.slice(0, end)).flatMap(line => {
			const match = line.match(/^- `([^`]+)`(?: and `([^`]+)`)?/);
			return match ? [match[1], ...(match[2] ? [match[2]] : [])] : [];
		});
		const files = direct(join(SKILLS, "ulw", "playbooks"), ".md").map(file => basename(file, ".md"));
		expect({
			missingFromSection3: files.filter(id => !listed.includes(id)).sort(),
			notAPlaybookFile: listed.filter(id => !files.includes(id)).sort(),
			duplicated: listed.filter((id, index) => listed.indexOf(id) !== index).sort(),
		}).toEqual({ missingFromSection3: [], notAPlaybookFile: [], duplicated: [] });
	});

	test("REQ2b: the principles index lists exactly the principle-* skill directories", () => {
		const body = text.get(join(SKILLS, "ulw", "references", "principles.md")) ?? "";
		const listed = [...body.matchAll(/^- \[`(principle-[^`]+)`\]/gm)].map(match => match[1]);
		const dirs = skillNames.filter(name => name.startsWith("principle-"));
		expect({
			missingFromIndex: dirs.filter(id => !listed.includes(id)).sort(),
			notADirectory: listed.filter(id => !dirs.includes(id)).sort(),
			duplicated: listed.filter((id, index) => listed.indexOf(id) !== index).sort(),
		}).toEqual({ missingFromIndex: [], notADirectory: [], duplicated: [] });
	});

	test("REQ3: every skill is reachable from rules, RULES.md and ulw through skill:// references", () => {
		const reached = new Set<string>();
		const queue: string[] = [];
		const visit = (name: string) => {
			if (skillNames.includes(name) && !reached.has(name)) {
				reached.add(name);
				queue.push(name);
			}
		};
		visit("ulw");
		for (const ref of refs) {
			const fromRoot = ref.file === join(AGENT, "RULES.md") || ref.file.startsWith(join(AGENT, "rules") + "/");
			if (fromRoot) visit(ref.name);
		}
		for (let name = queue.shift(); name !== undefined; name = queue.shift()) for (const ref of refs) if (inside(ref.file, name)) visit(ref.name);
		expect(skillNames.filter(name => !reached.has(name)).map(name => `${name}: not reachable from rules/*.md, RULES.md or ulw`)).toEqual([]);
	});

	test("REQ4: no reference uses a step number of another file", () => {
		const pattern = /`(skill:\/\/[^`]+|playbooks\/[^`]+\.md)` (?:[A-Z][a-z]+ )?steps? \d/;
		const hits = [...text].flatMap(([file, body]) =>
			body.split("\n").flatMap((line, index) => (pattern.test(line) ? [`${rel(file)}:${index + 1}: ${line.trim().slice(0, 160)}`] : [])),
		);
		expect(hits).toEqual([]);
	});

	test("REQ5: the skills with a single inbound line are exactly the allowlist", () => {
		const lines = new Map<string, Set<string>>();
		for (const ref of refs) {
			if (inside(ref.file, ref.name)) continue;
			const set = lines.get(ref.name) ?? new Set<string>();
			set.add(`${rel(ref.file)}:${ref.line}`);
			lines.set(ref.name, set);
		}
		const single = skillNames.filter(name => lines.get(name)?.size === 1).sort();
		const expected = [...SINGLE_INBOUND_ALLOWLIST].sort();
		const diff = {
			singleButNotAllowed: single.filter(name => !expected.includes(name)).map(name => `${name} <- ${[...(lines.get(name) ?? [])].join("")}`),
			allowedButNotSingle: expected.filter(name => !single.includes(name)).map(name => `${name} has ${lines.get(name)?.size ?? 0} inbound lines`),
		};
		expect(diff).toEqual({ singleButNotAllowed: [], allowedButNotSingle: [] });
	});

	test("REQ6: byte budgets of the always-on rule bodies, ulw and routines", () => {
		const over: string[] = [];
		for (const file of direct(join(AGENT, "rules"), ".md")) {
			const raw = text.get(file) ?? "";
			const front = raw.match(/^---\n([\s\S]*?)\n---\n?/);
			if (front && /^alwaysApply:\s*true\s*$/m.test(front[1])) continue;
			const bytes = Buffer.byteLength(front ? raw.slice(front[0].length) : raw);
			if (bytes > RULE_BODY_BUDGET) over.push(`${rel(file)} body is ${bytes} bytes, budget ${RULE_BODY_BUDGET}`);
		}
		const size = (file: string) => Buffer.byteLength(readFileSync(file, "utf8"));
		const ulw = size(join(SKILLS, "ulw", "SKILL.md"));
		if (ulw > ULW_BUDGET) over.push(`skills/ulw/SKILL.md is ${ulw} bytes, budget ${ULW_BUDGET}`);
		const routines = size(join(AGENT, "rules", "routines.md"));
		if (routines > ROUTINES_BUDGET) over.push(`rules/routines.md is ${routines} bytes, budget ${ROUTINES_BUDGET}`);
		for (const [name, budget] of Object.entries(ALWAYS_ON_BUDGET)) if (size(join(AGENT, name)) > budget) over.push(`${name} is ${size(join(AGENT, name))} bytes, budget ${budget}`);
		expect(over).toEqual([]);
	});
});
