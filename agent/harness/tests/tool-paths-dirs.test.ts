import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashDirs } from "../gate/tool-paths.ts";

let root = "";
let spaced = "";
let plain = "";
let previousHome: string | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "bash-dirs-")));
	plain = join(root, "repo");
	spaced = join(root, "my repo");
	for (const dir of [plain, spaced]) {
		mkdirSync(dir);
		writeFileSync(join(dir, "f.ts"), "x\n");
	}
	previousHome = process.env.HOME;
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	rmSync(root, { recursive: true, force: true });
});

const dirsOf = (command: string): string[] => bashDirs({ command }, "/somewhere/else");

describe("bashDirs finds the directory of every absolute path the command names", () => {
	test("an unquoted absolute path argument adds the directory of the file", () => {
		expect(dirsOf(`sed -i '' s/a/b/ ${plain}/f.ts`)).toContain(plain);
		expect(dirsOf(`cp a ${plain}/f.ts`)).toContain(plain);
		expect(dirsOf(`echo x > ${plain}/f.ts`)).toContain(plain);
	});

	test("a double- or single-quoted path with a space adds its directory", () => {
		expect(dirsOf(`cat > "${spaced}/f.ts"`)).toContain(spaced);
		expect(dirsOf(`cp a '${spaced}/f.ts'`)).toContain(spaced);
	});

	test("a path to a directory, or ending in a slash, adds that directory itself", () => {
		expect(dirsOf(`cp -r a ${plain}`)).toContain(plain);
		expect(dirsOf(`cp -r a ${plain}/new/`)).toContain(join(plain, "new"));
	});

	test("a file that does not exist yet adds the directory it would be in", () => {
		expect(dirsOf(`touch ${plain}/not/yet.ts`)).toContain(join(plain, "not"));
	});

	test("~/, $HOME/ and ${HOME}/ paths are expanded with the home directory, quoted or not", () => {
		process.env.HOME = root;
		expect(dirsOf("cp a ~/repo/f.ts")).toContain(plain);
		expect(dirsOf("cp a $HOME/repo/f.ts")).toContain(plain);
		expect(dirsOf("cp a ${HOME}/repo/f.ts")).toContain(plain);
		expect(dirsOf('cp a "$HOME/my repo/f.ts"')).toContain(spaced);
		expect(dirsOf('cp a "${HOME}/my repo/f.ts"')).toContain(spaced);
		expect(dirsOf("cp a '~/my repo/f.ts'")).toContain(spaced);
	});

	test("the working directory, a cd target and a git -C target stay, in order, and nothing is listed twice", () => {
		const dirs = bashDirs({ command: `cd ${plain} && git -C "${spaced}" status && cat ${plain}/f.ts` }, "/somewhere/else");
		expect(dirs).toEqual(["/somewhere/else", plain, spaced]);
	});

	test("a relative path or a glob adds nothing", () => {
		expect(dirsOf("cp a b/f.ts ./g.ts")).toEqual(["/somewhere/else"]);
		expect(dirsOf(`ls ${plain}/*.ts`)).not.toContain(join(plain, "*.ts"));
	});
});
