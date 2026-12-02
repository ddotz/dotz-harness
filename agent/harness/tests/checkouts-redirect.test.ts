import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Placement } from "../checkouts/place.ts";
import { folderWrites, redirectPath, slotCall } from "../checkouts/redirect.ts";

let root = "";
let folder = "";
let slot = "";
let placement: Placement;
const originalHome = process.env.HOME;

function touch(dir: string, file: string): void {
	mkdirSync(join(dir, file, ".."), { recursive: true });
	writeFileSync(join(dir, file), "x\n");
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "checkouts-redirect-")));
	folder = join(root, "folder");
	slot = join(root, "slot");
	for (const dir of [folder, slot]) {
		touch(dir, "web/js/x.js");
		touch(dir, "web/js/y.js");
		touch(dir, "f.ts");
		touch(dir, "src/a.ts");
	}
	touch(folder, "only-folder.ts");
	touch(root, "folder-old/x");
	symlinkSync(folder, join(root, "link"));
	placement = { name: "main-folder-1", path: slot, folder, n: 1, subdir: "" };
});

afterAll(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	rmSync(root, { recursive: true, force: true });
});

describe("redirectPath: edit", () => {
	test("a hashline header becomes the slot path and keeps its tag, the body is untouched", () => {
		const input = { input: `[${folder}/web/js/x.js#1A2B]\nPUT 1.=1:\n+const a = "${folder}/f.ts";\n` };
		const out = redirectPath(placement, "edit", input);
		expect(out?.input).toEqual({ input: `[${slot}/web/js/x.js#1A2B]\nPUT 1.=1:\n+const a = "${folder}/f.ts";\n` });
		expect(out?.moved).toEqual([`${folder}/web/js/x.js`]);
	});

	test("a two-file patch with one folder path and one relative path changes only the first", () => {
		const input = { input: `*** Begin Patch\n[${folder}/web/js/x.js#1A2B]\nPUT 1.=1:\n+a\n[web/js/y.js#3C4D]\nPUT 1.=1:\n+b\n*** End Patch` };
		const out = redirectPath(placement, "edit", input);
		expect(out?.input.input).toBe(`*** Begin Patch\n[${slot}/web/js/x.js#1A2B]\nPUT 1.=1:\n+a\n[web/js/y.js#3C4D]\nPUT 1.=1:\n+b\n*** End Patch`);
		expect(out?.moved).toHaveLength(1);
	});

	test("two folder headers both move, and a MV target under the folder moves with them", () => {
		const input = { input: `[${folder}/web/js/x.js#1A2B]\nMV ${folder}/web/js/z.js\n[${folder}/f.ts#5E6F]\nPUT >$:\n+x\n` };
		const out = redirectPath(placement, "edit", input);
		expect(out?.input.input).toBe(`[${slot}/web/js/x.js#1A2B]\nMV ${slot}/web/js/z.js\n[${slot}/f.ts#5E6F]\nPUT >$:\n+x\n`);
		expect(out?.moved).toHaveLength(3);
	});

	test("a header of a file only the folder has still moves: an edit must not reach the folder", () => {
		const out = redirectPath(placement, "edit", { input: `[${folder}/only-folder.ts#1A2B]\nPUT 1.=1:\n+x\n` });
		expect(out?.input.input).toBe(`[${slot}/only-folder.ts#1A2B]\nPUT 1.=1:\n+x\n`);
	});

	test("the other edit modes' file headers and path field move too", () => {
		const patch = redirectPath(placement, "edit", { input: `*** Begin Patch\n*** Update File: ${folder}/f.ts\n*** Move to: ${folder}/g.ts\n*** End Patch` });
		expect(patch?.input.input).toBe(`*** Begin Patch\n*** Update File: ${slot}/f.ts\n*** Move to: ${slot}/g.ts\n*** End Patch`);
		const replace = redirectPath(placement, "edit", { path: `${folder}/f.ts`, old_string: "a", new_string: "b" });
		expect(replace?.input).toEqual({ path: `${slot}/f.ts`, old_string: "a", new_string: "b" });
	});

	test("a patch of paths relative to the working directory or already in the slot is not a redirect", () => {
		expect(redirectPath(placement, "edit", { input: `[web/js/x.js#1A2B]\nPUT 1.=1:\n+x\n` })).toBeUndefined();
		expect(redirectPath(placement, "edit", { input: `[${slot}/web/js/x.js#1A2B]\nPUT 1.=1:\n+x\n` })).toBeUndefined();
	});

	test("text in an op body that looks like a header is not a header", () => {
		expect(redirectPath(placement, "edit", { input: `[web/js/x.js#1A2B]\nPUT 1.=1:\n+[${folder}/f.ts#1A2B]\n` })).toBeUndefined();
	});
});

describe("redirectPath: path fields", () => {
	test("a read keeps its line selector", () => {
		expect(redirectPath(placement, "read", { path: `${folder}/f.ts:50-80` })?.input).toEqual({ path: `${slot}/f.ts:50-80` });
		expect(redirectPath(placement, "read", { path: `${folder}/f.ts:raw` })?.input).toEqual({ path: `${slot}/f.ts:raw` });
		expect(redirectPath(placement, "read", { path: `${folder}/f.ts:1-30,:-30` })?.input).toEqual({ path: `${slot}/f.ts:1-30,:-30` });
	});

	test("a grep path list changes the folder entry only", () => {
		const out = redirectPath(placement, "grep", { pattern: `${folder}`, path: `a;${folder}/src` });
		expect(out?.input).toEqual({ pattern: `${folder}`, path: `a;${slot}/src` });
		expect(out?.moved).toEqual([`${folder}/src`]);
	});

	test("a glob with a trailing slash or a glob tail moves and keeps both", () => {
		expect(redirectPath(placement, "glob", { path: `${folder}/src/` })?.input.path).toBe(`${slot}/src/`);
		expect(redirectPath(placement, "glob", { path: `${folder}/web/**/*.js; src/*.ts` })?.input.path).toBe(`${slot}/web/**/*.js; src/*.ts`);
	});

	test("ast_edit paths move entry by entry and ops stay", () => {
		const input = { ops: [{ pat: `${folder}`, out: "" }], paths: [`${folder}/src/a.ts`, "web/js/x.js", `${slot}/f.ts`] };
		const out = redirectPath(placement, "ast_edit", input);
		expect(out?.input).toEqual({ ops: input.ops, paths: [`${slot}/src/a.ts`, "web/js/x.js", `${slot}/f.ts`] });
	});

	test("a write to the folder moves and its content stays", () => {
		const out = redirectPath(placement, "write", { path: `${folder}/new/file.md`, content: `see ${folder}/f.ts` });
		expect(out?.input).toEqual({ path: `${slot}/new/file.md`, content: `see ${folder}/f.ts` });
	});

	test("the folder itself moves to the slot root", () => {
		expect(redirectPath(placement, "read", { path: folder })?.input.path).toBe(slot);
		expect(redirectPath(placement, "grep", { pattern: "x", path: `${folder}/` })?.input.path).toBe(`${slot}/`);
	});
});

describe("redirectPath: what stays", () => {
	test("a sibling that starts with the folder's name is not under the folder", () => {
		expect(redirectPath(placement, "write", { path: `${folder}-old/x` })).toBeUndefined();
		expect(redirectPath(placement, "read", { path: `${folder}-old/x:1-5` })).toBeUndefined();
	});

	test("internal and web URLs, relative paths and slot paths", () => {
		for (const path of ["skill://x", "local://plan.md", "omp://tools/read.md", "agent://Main", "https://example.com/a", "web/js/x.js", `${slot}/f.ts`, "/etc/hosts", ""]) {
			expect(redirectPath(placement, "read", { path })).toBeUndefined();
			expect(redirectPath(placement, "write", { path })).toBeUndefined();
		}
	});

	test("a .. segment is resolved before the folder test", () => {
		expect(redirectPath(placement, "write", { path: `${folder}/../elsewhere/x` })).toBeUndefined();
		expect(redirectPath(placement, "write", { path: `${folder}/../folder/f.ts` })?.input.path).toBe(`${slot}/f.ts`);
	});

	test("other tools, other fields and a non-object input", () => {
		expect(redirectPath(placement, "bash", { command: `cat ${folder}/f.ts` })).toBeUndefined();
		expect(redirectPath(placement, "task", { path: `${folder}/f.ts` })).toBeUndefined();
		expect(redirectPath(placement, "grep", { pattern: `${folder}/f.ts`, path: "src" })).toBeUndefined();
		expect(redirectPath(placement, "write", { path: "f.ts", content: `${folder}/f.ts` })).toBeUndefined();
		expect(redirectPath(placement, "read", "not an object")).toBeUndefined();
		expect(redirectPath(placement, "read", undefined)).toBeUndefined();
		expect(redirectPath(placement, "read", { path: 7 })).toBeUndefined();
	});
});

describe("redirectPath: reads of files only the folder has", () => {
	test("read, grep and glob keep such a path, with or without a selector", () => {
		expect(redirectPath(placement, "read", { path: `${folder}/only-folder.ts` })).toBeUndefined();
		expect(redirectPath(placement, "read", { path: `${folder}/only-folder.ts:1-5` })).toBeUndefined();
		expect(redirectPath(placement, "grep", { pattern: "x", path: `${folder}/only-folder.ts` })).toBeUndefined();
		expect(redirectPath(placement, "glob", { path: `${folder}/only-folder.ts` })).toBeUndefined();
	});

	test("a write to the same path is redirected", () => {
		expect(redirectPath(placement, "write", { path: `${folder}/only-folder.ts`, content: "y" })?.input.path).toBe(`${slot}/only-folder.ts`);
		expect(redirectPath(placement, "ast_edit", { ops: [], paths: [`${folder}/only-folder.ts`] })?.input.paths).toEqual([`${slot}/only-folder.ts`]);
	});

	test("a list keeps the folder-only entry and moves the others", () => {
		const out = redirectPath(placement, "grep", { pattern: "x", path: `${folder}/only-folder.ts;${folder}/src` });
		expect(out?.input.path).toBe(`${folder}/only-folder.ts;${slot}/src`);
	});

	test("a path that exists in neither tree moves, so the slot reports the miss", () => {
		expect(redirectPath(placement, "read", { path: `${folder}/missing.ts` })?.input.path).toBe(`${slot}/missing.ts`);
	});
});

describe("redirectPath: spellings of the folder", () => {
	test("a symlink to the folder matches by real path, and the slot path written is the real one", () => {
		expect(redirectPath(placement, "write", { path: `${root}/link/web/js/x.js` })?.input.path).toBe(`${slot}/web/js/x.js`);
		expect(redirectPath(placement, "read", { path: `${root}/link/f.ts:5-9` })?.input.path).toBe(`${slot}/f.ts:5-9`);
	});

	test("a placement whose folder or slot is a symlink compares and writes real paths", () => {
		const viaLinks: Placement = { ...placement, folder: join(root, "link"), path: join(root, "slot-link") };
		symlinkSync(slot, viaLinks.path);
		expect(redirectPath(viaLinks, "write", { path: `${folder}/f.ts` })?.input.path).toBe(`${slot}/f.ts`);
		expect(redirectPath(viaLinks, "write", { path: `${root}/link/f.ts` })?.input.path).toBe(`${slot}/f.ts`);
	});

	test("the macOS /private/tmp spelling of a /tmp folder matches", () => {
		const real = realpathSync("/tmp");
		if (real === "/tmp") return;
		const base = mkdtempSync(join("/tmp", "checkouts-redirect-tmp-"));
		try {
			const f = join(realpathSync(base), "folder");
			mkdirSync(f);
			const s: Placement = { ...placement, folder: f };
			expect(redirectPath(s, "write", { path: join(base, "folder", "a.ts") })?.input.path).toBe(`${slot}/a.ts`);
			expect(redirectPath(s, "write", { path: join(f, "a.ts") })?.input.path).toBe(`${slot}/a.ts`);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("a ~/ spelling and a file:// spelling of a folder under the home directory match", () => {
		const home = join(root, "home");
		const homeFolder = join(home, "proj");
		mkdirSync(homeFolder, { recursive: true });
		process.env.HOME = home;
		const own: Placement = { ...placement, folder: homeFolder };
		expect(redirectPath(own, "write", { path: "~/proj/a.ts" })?.input.path).toBe(`${slot}/a.ts`);
		expect(redirectPath(own, "write", { path: "~/proj" })?.input.path).toBe(slot);
		expect(redirectPath(own, "write", { path: "~/proj-old/a.ts" })).toBeUndefined();
		expect(redirectPath(own, "read", { path: `file://${homeFolder}/a.ts` })?.input.path).toBe(`file://${slot}/a.ts`);
	});
});

describe("redirectPath: a copied [path#TAG] header as a path", () => {
	test("a write path in the header form moves inside the wrapper and keeps its tag", () => {
		expect(redirectPath(placement, "write", { path: `[${folder}/src/a.ts#1A2B]`, content: "y" })?.input).toEqual({ path: `[${slot}/src/a.ts#1A2B]`, content: "y" });
		expect(redirectPath(placement, "write", { path: `[${folder}/src/a.ts]` })?.input.path).toBe(`[${slot}/src/a.ts]`);
	});

	test("a header of a relative path, a slot path or a sibling of the folder stays", () => {
		for (const path of ["[src/a.ts#1A2B]", `[${slot}/src/a.ts#1A2B]`, `[${folder}-old/x#1A2B]`]) expect(redirectPath(placement, "write", { path })).toBeUndefined();
	});

	test("a read of a header whose file only the folder has stays on the folder", () => {
		expect(redirectPath(placement, "read", { path: `[${folder}/only-folder.ts#1A2B]` })).toBeUndefined();
	});
});

describe("redirectPath: file content is never rewritten", () => {
	const sloppyOf = (): string =>
		[
			`*** Edit File: ${folder}/src/a.ts`,
			"*** Find",
			"old",
			"*** Replace",
			`[${folder}/src/a.ts]`,
			`MV ${folder}/docs/x`,
			`*** Update File: ${folder}/z`,
			`*** Move to: ${folder}/w`,
			`  [${folder}/src/a.ts#1A2B]`,
			"",
		].join("\n");

	test("a sloppy payload moves only its Edit File header", () => {
		const sloppy = sloppyOf();
		const out = redirectPath(placement, "edit", { input: sloppy });
		expect(out?.input.input).toBe(sloppy.replace(`*** Edit File: ${folder}/src/a.ts`, `*** Edit File: ${slot}/src/a.ts`));
		expect(out?.moved).toEqual([`${folder}/src/a.ts`]);
	});

	test("a sloppy header that ends in all keeps the word", () => {
		const out = redirectPath(placement, "edit", { input: `*** Edit File: ${folder}/src/a.ts all\n*** Find\nx\n*** Replace\ny\n` });
		expect(out?.input.input).toBe(`*** Edit File: ${slot}/src/a.ts all\n*** Find\nx\n*** Replace\ny\n`);
	});

	const envelope = (header: string, move: string): string =>
		[
			"*** Begin Patch",
			header,
			move,
			`@@ [${folder}/src/a.ts#1A2B]`,
			` [${folder}/src/a.ts#1A2B]`,
			` MV ${folder}/docs/x`,
			`-[${folder}/old.ts]`,
			`+MV ${folder}/new.ts`,
			`+*** Update File: ${folder}/z`,
			"*** End Patch",
			"",
		].join("\n");

	test("an apply_patch payload moves its section and Move to headers and leaves context, hunk and added lines", () => {
		const input = envelope(`*** Update File: ${folder}/src/a.ts`, `*** Move to: ${folder}/src/b.ts`);
		const out = redirectPath(placement, "apply_patch", { input });
		expect(out?.input.input).toBe(envelope(`*** Update File: ${slot}/src/a.ts`, `*** Move to: ${slot}/src/b.ts`));
		expect(out?.moved).toHaveLength(2);
		const add = redirectPath(placement, "edit", { input: envelope(`*** Add File: ${folder}/n.ts`, `*** Delete File: ${folder}/d.ts`) });
		expect(add?.input.input).toBe(envelope(`*** Add File: ${slot}/n.ts`, `*** Delete File: ${slot}/d.ts`));
	});

	test("an apply_patch payload whose only folder paths are in context and body lines is not a redirect", () => {
		expect(redirectPath(placement, "edit", { input: envelope("*** Update File: src/a.ts", "*** Move to: src/b.ts") })).toBeUndefined();
	});

	test("a hashline payload moves headers and MV and never a + row", () => {
		const body = `+[${folder}/src/a.ts#1A2B]\n+MV ${folder}/docs/x\n++*** Update File: ${folder}/z\n`;
		const out = redirectPath(placement, "edit", { input: `[${folder}/src/a.ts#1A2B]\nPUT >$:\n${body}MV ${folder}/src/c.ts\n` });
		expect(out?.input.input).toBe(`[${slot}/src/a.ts#1A2B]\nPUT >$:\n${body}MV ${slot}/src/c.ts\n`);
	});
});

describe("redirectPath: edits[].rename and the apply_patch tool name", () => {
	test("a rename target under the folder moves and the diff stays", () => {
		const input = { path: `${folder}/src/a.ts`, edits: [{ op: "update", rename: `${folder}/src/b.ts`, diff: `@@\n-${folder}/x\n+${folder}/y` }, { diff: "@@" }, "text"] };
		const out = redirectPath(placement, "edit", input);
		expect(out?.input).toEqual({ path: `${slot}/src/a.ts`, edits: [{ op: "update", rename: `${slot}/src/b.ts`, diff: `@@\n-${folder}/x\n+${folder}/y` }, { diff: "@@" }, "text"] });
		expect(out?.moved).toEqual([`${folder}/src/a.ts`, `${folder}/src/b.ts`]);
	});

	test("a rename that is relative or already in the slot is not a redirect", () => {
		expect(redirectPath(placement, "edit", { path: "src/a.ts", edits: [{ rename: "src/b.ts" }, { rename: `${slot}/c.ts` }] })).toBeUndefined();
	});

	test("apply_patch is a writing tool: a folder path in its path field moves even to a file only the folder has", () => {
		expect(redirectPath(placement, "apply_patch", { path: `${folder}/only-folder.ts` })?.input.path).toBe(`${slot}/only-folder.ts`);
	});
});

describe("folderWrites", () => {
	test("a header whose path holds a ] is not rewritten and is still reported with its slot path", () => {
		const input = { input: `[${folder}/we]ird/a.ts#1A2B]\nPUT >$:\n+x\n` };
		expect(redirectPath(placement, "edit", input)).toBeUndefined();
		expect(folderWrites(placement, "edit", input, slot)).toEqual([{ named: `${folder}/we]ird/a.ts`, use: `${slot}/we]ird/a.ts` }]);
	});

	test("a magic section line naming a folder path is reported, one inside a code fence is not", () => {
		expect(folderWrites(placement, "edit", { input: `# ${folder}/src/a.ts\n- rename x\n` }, slot)).toEqual([{ named: `${folder}/src/a.ts`, use: `${slot}/src/a.ts` }]);
		expect(folderWrites(placement, "edit", { input: `# src/b.ts\n\`\`\`\n# ${folder}/src/a.ts\n\`\`\`\n` }, slot)).toEqual([]);
	});

	test("a call that names only slot or relative paths reports nothing", () => {
		expect(folderWrites(placement, "write", { path: `${slot}/f.ts`, content: `${folder}/f.ts` }, slot)).toEqual([]);
		expect(folderWrites(placement, "edit", { input: `[src/a.ts#1A2B]\nPUT >$:\n+x\n` }, slot)).toEqual([]);
	});

	test("a read-only tool is never reported", () => {
		expect(folderWrites(placement, "read", { path: `${folder}/f.ts` }, slot)).toEqual([]);
		expect(folderWrites(placement, "grep", { pattern: "x", path: `${folder}/f.ts` }, slot)).toEqual([]);
	});

	test("a sloppy edit whose body lines look like file headers is not reported: they are content", () => {
		const body = [`MV ${folder}/x`, `*** Update File: ${folder}/z`, `[${folder}/q.ts#1A2B]`, `# ${folder}/docs/x`].join("\n");
		expect(folderWrites(placement, "edit", { input: `*** Edit File: src/a.ts\n*** Replace\n${body}\n` }, slot)).toEqual([]);
		expect(folderWrites(placement, "edit", { input: `*** Edit File: ../${basename(folder)}/src/a.ts\n*** Replace\nx\n` }, slot)).toEqual([{ named: `${folder}/src/a.ts`, use: `${slot}/src/a.ts` }]);
	});

	test("a rename that is relative into the folder is reported", () => {
		expect(folderWrites(placement, "edit", { path: "src/a.ts", edits: [{ rename: `../${basename(folder)}/b.ts`, diff: "@@\n" }] }, slot)).toEqual([{ named: `${folder}/b.ts`, use: `${slot}/b.ts` }]);
	});
});

describe("redirectPath: a magic-mode payload", () => {
	test("lines inside its code fences that look like hashline headers or MV stay byte-identical", () => {
		const input = { input: `# src/a.ts\nAppend this block:\n\`\`\`\nMV ${folder}/docs/x\n[${folder}/src/a.ts#1A2B]\n\`\`\`\n` };
		expect(redirectPath(placement, "edit", input)).toBeUndefined();
	});
});

describe("slotCall", () => {
	let bin = "";
	let count = "";
	const savedPath = process.env.PATH;
	const listing = (rows: object[]): string => JSON.stringify({ checkouts: rows, snapshots: [] });
	const fakeOvnfs = (body: string): void => {
		writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\necho x >> "${count}"\n${body}\n`);
		chmodSync(join(bin, "ovnfs"), 0o755);
	};
	const asked = (): number => (existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").length : 0);
	const row = (path: string): object => ({ name: "main-folder-1", path, source: folder, base: "b_1", git: true, dirty: false, created: "2026-11-23T07:04:23Z", touched: "2026-11-23T07:04:23Z" });

	beforeAll(() => {
		bin = join(root, "bin");
		mkdirSync(bin);
		count = join(root, "asked");
		process.env.PATH = `${bin}:${savedPath ?? ""}`;
	});
	afterAll(() => {
		process.env.PATH = savedPath;
	});

	test("a cwd inside a slot gets the redirected input with its placement", () => {
		const cwd = join(root, "in-slot");
		mkdirSync(join(cwd, "sub"), { recursive: true });
		const listed = join(root, "in-slot.json");
		writeFileSync(listed, listing([{ ...row(cwd), name: "main-folder-1" }]));
		fakeOvnfs(`cat "${listed}"`);
		const out = slotCall(join(cwd, "sub"), "write", { path: `${folder}/f.ts`, content: "y" });
		expect(out.input).toEqual({ path: `${cwd}/f.ts`, content: "y" });
		expect(out.placement?.path).toBe(cwd);
		expect(out.moved).toEqual([`${folder}/f.ts`]);
	});

	test("a slot cwd whose call names no folder path gets the input back as given", () => {
		const cwd = join(root, "in-slot");
		const input = { path: "f.ts", content: "y" };
		const out = slotCall(cwd, "write", input);
		expect(out.input).toBe(input);
		expect(out.placement?.path).toBe(cwd);
		expect(out.moved).toEqual([]);
	});

	test("a tool that is not a file tool never asks ovnfs", () => {
		const cwd = join(root, "bash-cwd");
		mkdirSync(cwd);
		rmSync(count, { force: true });
		fakeOvnfs("exit 1");
		const input = { command: `cat ${folder}/f.ts` };
		expect(slotCall(cwd, "bash", input).input).toBe(input);
		expect(asked()).toBe(0);
	});
});

describe("an ast_edit scoped above the folder", () => {
	const above = (input: Record<string, unknown>) => folderWrites(placement, "ast_edit", { ops: [], ...input }, slot).map(found => found.named);

	test("a path that is an ancestor directory of the folder is reported, whichever way it is spelled", () => {
		expect(above({ paths: [root] })).toEqual([root]);
		expect(above({ path: `${root}/` })).toEqual([`${root}/`]);
		expect(above({ paths: [".."] })).toEqual([".."]);
		expect(above({ paths: [`${folder}/../`] })).toEqual([`${folder}/../`]);
		expect(above({ paths: [`${root}/link/..`] })).toEqual([`${root}/link/..`]);
		expect(above({ paths: ["/"] })).toEqual(["/"]);
	});

	test("a glob whose fixed prefix is an ancestor of the folder is reported", () => {
		expect(above({ paths: [`${root}/**/*.ts`] })).toEqual([`${root}/**/*.ts`]);
		expect(above({ path: `${root}/*/src/a.ts` })).toEqual([`${root}/*/src/a.ts`]);
		expect(above({ paths: [`${root}/fol*/src/a.ts`] })).toEqual([`${root}/fol*/src/a.ts`]);
		expect(above({ paths: ["/**/*.ts"] })).toEqual(["/**/*.ts"]);
		expect(above({ paths: ["../**/*.ts"] })).toEqual(["../**/*.ts"]);
	});

	test("a ; list is reported for the entry that is above the folder only", () => {
		expect(above({ path: `${slot}/src/a.ts; ${root}/**/*.ts` })).toEqual([`${root}/**/*.ts`]);
	});

	test("an entry that joins paths with a comma or a space, which omp splits, is reported for the part in or above the folder", () => {
		expect(above({ paths: [`src/a.ts,${folder}/src/b.ts`] })).toEqual([`${folder}/src/b.ts`]);
		expect(above({ paths: [`src/a.ts, ${root}/**/*.ts`] })).toEqual([`${root}/**/*.ts`]);
		expect(above({ paths: [`src/a.ts ${root}`] })).toEqual([root]);
		expect(above({ paths: [`${slot}/my file.ts`, "src/a.ts,src/b.ts"] })).toEqual([]);
	});

	test("a path above the folder that cannot reach it passes: a sibling directory, a glob whose fixed prefix is a sibling, the slot itself", () => {
		expect(above({ paths: [`${root}/folder-old`] })).toEqual([]);
		expect(above({ paths: [`${root}/folder-old/**/*.ts`] })).toEqual([]);
		expect(above({ paths: [`${root}/nothing-here/*.ts`] })).toEqual([]);
		expect(above({ paths: [slot, `${slot}/**/*.ts`, "src/*.ts", "**/*.ts"] })).toEqual([]);
	});

	test("the report carries the slot root as the path to use", () => {
		expect(folderWrites(placement, "ast_edit", { ops: [], paths: [`${root}/**/*.ts`] }, slot)).toEqual([{ named: `${root}/**/*.ts`, use: slot, above: true }]);
	});

	test("a call above the folder in a read-only tool is not reported, nor is the same path in edit or write", () => {
		expect(folderWrites(placement, "read", { path: root }, slot)).toEqual([]);
		expect(folderWrites(placement, "grep", { pattern: "x", path: `${root}/**/*.ts` }, slot)).toEqual([]);
		expect(folderWrites(placement, "glob", { path: `${root}/**/*.ts` }, slot)).toEqual([]);
		expect(folderWrites(placement, "write", { path: root, content: "x" }, slot)).toEqual([]);
	});
});
