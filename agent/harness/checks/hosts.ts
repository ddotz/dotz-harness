import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const HOST_HOOK_DIRS = [join(homedir(), ".claude/hooks"), join(homedir(), ".gemini/config/plugins/harness-foundation/hooks")];
export const HOST_IMPORT_ROOT = join(homedir(), "Code/harness-foundation");

const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g;
const NAMED = /\bimport\s+(type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
const TYPE_EXPORT = /^\s*export\s+(?:declare\s+)?(?:type|interface)\s+([\w$]+)/gm;
const transpiler = new Bun.Transpiler({ loader: "ts" });

function hostFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : hostFiles(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

function repoRelativePathInside(importRoot: string, file: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".") && !isAbsolute(specifier)) return undefined;
	const rel = relative(importRoot, resolve(dirname(file), specifier));
	return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}

function exportsUnlessStarReexport(path: string): Set<string> | undefined {
	const source = readFileSync(path, "utf8");
	if (/^\s*export\s+\*\s+from\b/m.test(source)) return undefined;
	return new Set([...transpiler.scan(source).exports, ...[...source.matchAll(TYPE_EXPORT)].map(match => match[1])]);
}

export function hostImportProblems(input: { tree: string; importRoot: string; hostDirs: readonly string[] }): string[] {
	const { tree, importRoot, hostDirs } = input;
	const problems: string[] = [];
	for (const dir of hostDirs.filter(d => existsSync(d))) {
		for (const file of hostFiles(dir)) {
			const text = readFileSync(file, "utf8");
			const at = (index: number) => `${file}:${text.slice(0, index).split("\n").length}`;
			for (const match of text.matchAll(SPECIFIER)) {
				const rel = repoRelativePathInside(importRoot, file, match[1]);
				if (rel !== undefined && !existsSync(join(tree, rel))) {
					problems.push(`${at(match.index)} imports ${rel}, which this tree does not have`);
				}
			}
			for (const match of text.matchAll(NAMED)) {
				const rel = repoRelativePathInside(importRoot, file, match[3]);
				if (match[1] || rel === undefined || !existsSync(join(tree, rel))) continue;
				const exported = exportsUnlessStarReexport(join(tree, rel));
				if (!exported) continue;
				const names = match[2]
					.split(",")
					.map(part => part.trim())
					.filter(part => part && !part.startsWith("type "))
					.map(part => part.split(/\s+as\s+/)[0]);
				for (const name of names.filter(n => !exported.has(n))) {
					problems.push(`${at(match.index)} imports ${name} from ${rel}, which no longer exports it`);
				}
			}
		}
	}
	return problems;
}

if (import.meta.main) {
	const tree = realpathSync(process.argv[2] ?? "../..");
	const importRoot = process.env.HARNESS_IMPORT_ROOT || (existsSync(HOST_IMPORT_ROOT) ? HOST_IMPORT_ROOT : tree);
	const problems = hostImportProblems({ tree, importRoot, hostDirs: HOST_HOOK_DIRS });
	if (problems.length > 0) {
		console.error(`host hooks import harness files this tree removed or changed; update the hooks in the same change:\n- ${problems.join("\n- ")}`);
		process.exit(1);
	}
}
