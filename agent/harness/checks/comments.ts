import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isTestFile, wholeFileFindings } from "../gate/escape.ts";

const HARNESS = join(import.meta.dir, "..");
const DEFAULT_PATHS = [join(HARNESS, "..", "extensions"), HARNESS];
const SKIPPED_DIRECTORIES: readonly string[] = ["node_modules", ".git", "tests"];
const SKIPPED_RELATIVE_DIRECTORIES: readonly string[] = ["checks/fixtures"];

/** One comment the done gate's comment policy refuses: the absolute file, its 1-based line, and the text of that line's part of the comment. */
export interface RefusedComment {
	file: string;
	line: number;
	text: string;
}

function excluded(file: string, exclusions: readonly string[]): boolean {
	return exclusions.some(path => file === path || file.startsWith(path + sep));
}

function typescriptFiles(root: string, directory: string, exclusions: readonly string[]): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		const within = relative(root, path).split(sep).join("/");
		if (excluded(path, exclusions)) continue;
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRECTORIES.includes(entry.name) && !SKIPPED_RELATIVE_DIRECTORIES.includes(within)) found.push(...typescriptFiles(root, path, exclusions));
		} else if (entry.isFile() && entry.name.endsWith(".ts") && !isTestFile(within)) found.push(path);
	}
	return found;
}

/**
 * Every comment in the `.ts` files under `paths` that the done gate refuses in a change adding it: anything but an external-constraint line with a checkable reference or a doc comment directly above an exported declaration.
 * A path is a file, or a directory searched without `tests/`, `node_modules/`, `checks/fixtures` and test-named files; `exclusions` lists files and directories to skip.
 * The verdict is the gate's own classifier, so the two cannot disagree.
 */
export async function refusedComments(paths: readonly string[], exclusions: readonly string[] = []): Promise<RefusedComment[]> {
	const skipped = exclusions.map(path => resolve(path));
	const files = new Set<string>();
	for (const raw of paths) {
		const path = resolve(raw);
		if (excluded(path, skipped)) continue;
		if (statSync(path).isDirectory()) for (const file of typescriptFiles(path, path, skipped)) files.add(file);
		else files.add(path);
	}
	const ordered = [...files].sort();
	const findings = await wholeFileFindings("/", ordered.map(file => file.slice(1)));
	return findings.map(finding => ({ file: `/${finding.file ?? ""}`, line: finding.line ?? 0, text: finding.text ?? "" })).sort((left, right) => left.file.localeCompare(right.file, "en") || left.line - right.line);
}

interface Arguments {
	paths: string[];
	exclusions: string[];
}

function parseArguments(argv: readonly string[]): Arguments {
	const paths: string[] = [];
	const exclusions: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--exclude") {
			const value = argv[++index];
			if (value === undefined) throw new Error("comments: --exclude needs a path");
			exclusions.push(value);
		} else if (argument.startsWith("--exclude=")) exclusions.push(argument.slice("--exclude=".length));
		else paths.push(argument);
	}
	return { paths: paths.length > 0 ? paths : DEFAULT_PATHS, exclusions };
}

async function main(): Promise<number> {
	const { paths, exclusions } = parseArguments(process.argv.slice(2));
	const refused = await refusedComments(paths, exclusions);
	for (const comment of refused) console.log(`${relative(process.cwd(), comment.file)}:${comment.line}: ${comment.text}`);
	if (refused.length > 0) console.error(`comments: ${refused.length} refused comment${refused.length === 1 ? "" : "s"}`);
	return refused.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
}
