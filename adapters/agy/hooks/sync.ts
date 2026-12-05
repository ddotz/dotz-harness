#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { HARNESS_ROOT, PLUGIN_DATA, PLUGIN_ROOT, initHarnessEnv } from "./lib/paths.ts";

const CORE_RULE_FILES = [
	"agent/AGENTS.md",
	"agent/RULES.md",
] as const;

const GLOB_RULE_FILES = ["typescript.md", "tests.md"] as const;
const PRESERVED_SKILLS = new Set(["principles", "harness-ctl"]);

export interface SyncState {
	version: 1;
	commit: string;
	syncedAt: string;
	coreRuleHashes: Record<string, string>;
	driftedCoreFiles: string[];
}

export interface SyncOptions {
	sourceRepo?: string;
	pluginRoot?: string;
	pluginData?: string;
	force?: boolean;
}

export interface SyncResult {
	skipped: boolean;
	commit: string;
	updated: string[];
	removed: string[];
	driftedCoreFiles: string[];
}

function defaultSourceRepo(): string {
	return process.env.AGY_HARNESS_REPO || process.env.HARNESS_REPO || resolve(HARNESS_ROOT, "..", "..");
}

function syncStatePath(pluginData: string): string {
	return join(pluginData, "sync-state.json");
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function readGitHead(repo: string): string {
	try {
		return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 3_000 }).trim();
	} catch {
		return "";
	}
}

function loadSyncState(pluginData: string): SyncState | undefined {
	const path = syncStatePath(pluginData);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SyncState>;
		if (parsed.version !== 1 || typeof parsed.commit !== "string") return undefined;
		return {
			version: 1,
			commit: parsed.commit,
			syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : "",
			coreRuleHashes: parsed.coreRuleHashes && typeof parsed.coreRuleHashes === "object" ? parsed.coreRuleHashes : {},
			driftedCoreFiles: Array.isArray(parsed.driftedCoreFiles) ? parsed.driftedCoreFiles : [],
		};
	} catch {
		return undefined;
	}
}

function saveSyncState(pluginData: string, state: SyncState): void {
	mkdirSync(pluginData, { recursive: true });
	writeFileSync(syncStatePath(pluginData), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function writeIfChanged(path: string, content: string, updated: string[], pluginRoot: string): void {
	if (existsSync(path)) {
		try {
			if (readFileSync(path, "utf8") === content) return;
		} catch {
			// Fall through to overwrite
		}
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
	updated.push(relative(pluginRoot, path));
}

function stripDisableModelInvocation(md: string): string {
	const match = /^(---\n)([\s\S]*?)(\n---\n?)/.exec(md);
	if (!match) return md;
	const cleaned = match[2]
		.split("\n")
		.filter((line) => !/^disable-model-invocation\s*:/.test(line))
		.join("\n");
	return `${match[1]}${cleaned}${match[3]}${md.slice(match[0].length)}`;
}

function extractFrontmatterDesc(md: string): string {
	const match = /^---\n([\s\S]*?)\n---/.exec(md);
	if (!match) return "";
	const desc = /^description:\s*(?:"([^"]*)"|'([^']*)'|(.+))$/m.exec(match[1]);
	return (desc?.[1] ?? desc?.[2] ?? desc?.[3] ?? "").trim();
}

function adaptSkillContent(relFile: string, raw: string): string {
	return relFile === "SKILL.md" ? stripDisableModelInvocation(raw) : raw;
}

function walkSkillFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "test" || entry.name === "node_modules" || entry.name === ".DS_Store") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...walkSkillFiles(full));
		else if (!entry.name.endsWith(".test.ts")) files.push(full);
	}
	return files;
}

function syncSkills(sourceRepo: string, pluginRoot: string, updated: string[], removed: string[]): void {
	const srcSkills = join(sourceRepo, "agent", "skills");
	const dstSkills = join(pluginRoot, "skills");
	const srcEntries = existsSync(srcSkills)
		? readdirSync(srcSkills, { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => e.name)
				.sort()
		: [];

	if (srcEntries.length === 0 && !existsSync(dstSkills)) return;

	const principles: Array<{ name: string; desc: string }> = [];
	const expectedSkills = new Set<string>(PRESERVED_SKILLS);
	const expectedPrincipleFiles = new Set<string>();
	const refsDir = join(dstSkills, "principles", "references");

	for (const name of srcEntries) {
		const sDir = join(srcSkills, name);
		const skillMd = join(sDir, "SKILL.md");
		if (!existsSync(skillMd)) continue;

		if (name.startsWith("principle-")) {
			mkdirSync(refsDir, { recursive: true });
			const raw = readFileSync(skillMd, "utf8");
			principles.push({ name, desc: extractFrontmatterDesc(raw) });
			const refFile = `${name}.md`;
			expectedPrincipleFiles.add(refFile);
			writeIfChanged(join(refsDir, refFile), stripDisableModelInvocation(raw), updated, pluginRoot);
		} else {
			mkdirSync(dstSkills, { recursive: true });
			expectedSkills.add(name);
			const dDir = join(dstSkills, name);
			const expectedFiles = new Set<string>();
			for (const srcFile of walkSkillFiles(sDir)) {
				const rel = relative(sDir, srcFile);
				expectedFiles.add(rel);
				const dstFile = join(dDir, rel);
				const raw = readFileSync(srcFile, "utf8");
				const out = adaptSkillContent(rel, raw);
				writeIfChanged(dstFile, out, updated, pluginRoot);
			}
			if (existsSync(dDir)) {
				for (const existing of walkSkillFiles(dDir)) {
					const rel = relative(dDir, existing);
					if (!expectedFiles.has(rel)) {
						rmSync(existing, { force: true });
						removed.push(relative(pluginRoot, existing));
					}
				}
			}
		}
	}

	if (existsSync(refsDir)) {
		for (const file of readdirSync(refsDir)) {
			if (!expectedPrincipleFiles.has(file)) {
				const full = join(refsDir, file);
				rmSync(full, { force: true });
				removed.push(relative(pluginRoot, full));
			}
		}
	}

	if (principles.length > 0) {
		const rows = principles.map((p) => `| \`${p.name}\` | ${p.desc.replace(/\|/g, "\\|")} | [references/${p.name}.md](./references/${p.name}.md) |`).join("\n");
		const indexMd = `---
name: principles
description: >-
  Index of ${principles.length} engineering, architecture, and verification principles (principle-*).
  Read the specific reference file under references/ before citing any principle id in a reply.
---

# Engineering Principles Index

Read the specific reference file via \`read_file\` before citing any \`principle-<kebab>\` id in your final reply.

| Principle | When to apply | Reference |
| :--- | :--- | :--- |
${rows}
`;
		writeIfChanged(join(dstSkills, "principles", "SKILL.md"), indexMd, updated, pluginRoot);
	}

	if (existsSync(dstSkills)) {
		for (const entry of readdirSync(dstSkills, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (!expectedSkills.has(entry.name)) {
				const full = join(dstSkills, entry.name);
				rmSync(full, { recursive: true, force: true });
				removed.push(relative(pluginRoot, full));
			}
		}
	}
}

function mapAgentTools(rawTools: string | undefined): string[] {
	if (!rawTools) {
		return ["read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web"];
	}
	const mapped = new Set<string>();
	for (const token of rawTools.split(/[,\s]+/).map((t) => t.trim().toLowerCase()).filter(Boolean)) {
		if (token === "read" || token === "grep" || token === "glob") mapped.add("read_file");
		else if (token === "edit" || token === "ast_edit") mapped.add("edit_file");
		else if (token === "write") mapped.add("write_file");
		else if (token === "bash") {
			mapped.add("run_command");
			mapped.add("manage_task");
		} else if (token === "web_search") mapped.add("search_web");
	}
	return mapped.size > 0 ? [...mapped] : ["read_file"];
}

function convertAgentMarkdown(raw: string, filename: string): string {
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
	if (!match) return raw;
	const fm = match[1];
	const body = match[2];
	const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim() || basename(filename, ".md");
	const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim() || "";
	const toolsRaw = /^tools:\s*(.+)$/m.exec(fm)?.[1]?.trim();
	const tools = mapAgentTools(toolsRaw);

	return `---
name: ${name}
description: ${desc}
subagent: true
mainAgent: false
tools: [${tools.join(", ")}]
---
${body}`;
}

function syncAgents(sourceRepo: string, pluginRoot: string, updated: string[], removed: string[]): void {
	const srcAgents = join(sourceRepo, "agent", "agents");
	const dstAgents = join(pluginRoot, "agents");
	const srcFiles = existsSync(srcAgents) ? readdirSync(srcAgents).filter((f) => f.endsWith(".md")).sort() : [];
	if (srcFiles.length === 0 && !existsSync(dstAgents)) return;

	const expected = new Set<string>();
	if (srcFiles.length > 0) mkdirSync(dstAgents, { recursive: true });
	for (const file of srcFiles) {
		expected.add(file);
		const converted = convertAgentMarkdown(readFileSync(join(srcAgents, file), "utf8"), file);
		writeIfChanged(join(dstAgents, file), converted, updated, pluginRoot);
	}
	if (existsSync(dstAgents)) {
		for (const file of readdirSync(dstAgents).filter((f) => f.endsWith(".md"))) {
			if (!expected.has(file)) {
				const full = join(dstAgents, file);
				rmSync(full, { force: true });
				removed.push(relative(pluginRoot, full));
			}
		}
	}
}

function convertGlobRule(raw: string): string {
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
	if (!match) return raw;
	const fm = match[1];
	const body = match[2].replace(/^\n*/, "");
	const scopeLine = /^scope:\s*"([^"]+)"/m.exec(fm)?.[1] ?? "";
	const globs = [...new Set([...scopeLine.matchAll(/tool:(?:edit|write)\(([^)]+)\)/g)].map((m) => (m[1].startsWith("**/") ? m[1] : `**/${m[1]}`)))];
	const globsStr = globs.join(", ");

	return `---
trigger: glob
globs: "${globsStr}"
---

${body}`;
}

function syncGlobRules(sourceRepo: string, pluginRoot: string, updated: string[]): void {
	const srcRules = join(sourceRepo, "agent", "rules");
	const dstRules = join(pluginRoot, "rules");
	mkdirSync(dstRules, { recursive: true });
	for (const file of GLOB_RULE_FILES) {
		const src = join(srcRules, file);
		if (!existsSync(src)) continue;
		const converted = convertGlobRule(readFileSync(src, "utf8"));
		writeIfChanged(join(dstRules, file), converted, updated, pluginRoot);
	}
}

function computeCoreHashes(sourceRepo: string): Record<string, string> {
	const hashes: Record<string, string> = {};
	for (const rel of CORE_RULE_FILES) {
		const full = join(sourceRepo, rel);
		if (existsSync(full)) hashes[rel] = sha256(readFileSync(full, "utf8"));
	}
	return hashes;
}

export function ackCoreRules(options: SyncOptions = {}): SyncState {
	const sourceRepo = options.sourceRepo || defaultSourceRepo();
	const pluginData = options.pluginData || PLUGIN_DATA;
	const commit = readGitHead(sourceRepo);
	const current = loadSyncState(pluginData);
	const next: SyncState = {
		version: 1,
		commit: commit || current?.commit || "",
		syncedAt: new Date().toISOString(),
		coreRuleHashes: computeCoreHashes(sourceRepo),
		driftedCoreFiles: [],
	};
	saveSyncState(pluginData, next);
	return next;
}

export function syncPlugin(options: SyncOptions = {}): SyncResult {
	const sourceRepo = options.sourceRepo || defaultSourceRepo();
	const pluginRoot = options.pluginRoot || PLUGIN_ROOT;
	const pluginData = options.pluginData || PLUGIN_DATA;
	if (!existsSync(sourceRepo)) {
		return { skipped: true, commit: "", updated: [], removed: [], driftedCoreFiles: [] };
	}

	const head = readGitHead(sourceRepo);
	const prev = loadSyncState(pluginData);
	const currentCoreHashes = computeCoreHashes(sourceRepo);

	const core = new Set<string>(CORE_RULE_FILES);
	const driftedSet = new Set<string>((prev?.driftedCoreFiles ?? []).filter((rel) => core.has(rel)));
	if (prev) {
		for (const rel of CORE_RULE_FILES) {
			if (prev.coreRuleHashes[rel] && currentCoreHashes[rel] && prev.coreRuleHashes[rel] !== currentCoreHashes[rel]) {
				driftedSet.add(rel);
			}
		}
	}
	const driftedCoreFiles = [...driftedSet].sort();

	if (!options.force && prev && head && prev.commit === head && driftedCoreFiles.length === prev.driftedCoreFiles.length) {
		return { skipped: true, commit: head, updated: [], removed: [], driftedCoreFiles };
	}

	const updated: string[] = [];
	const removed: string[] = [];
	syncSkills(sourceRepo, pluginRoot, updated, removed);
	syncAgents(sourceRepo, pluginRoot, updated, removed);
	syncGlobRules(sourceRepo, pluginRoot, updated);

	saveSyncState(pluginData, {
		version: 1,
		commit: head,
		syncedAt: new Date().toISOString(),
		coreRuleHashes: prev ? { ...prev.coreRuleHashes } : currentCoreHashes,
		driftedCoreFiles,
	});

	return { skipped: false, commit: head, updated, removed, driftedCoreFiles };
}

export function main(): void {
	initHarnessEnv();
	const args = process.argv.slice(2);
	if (args.includes("--ack-core")) {
		const next = ackCoreRules();
		console.log(`Core rule hashes acknowledged at ${next.commit.slice(0, 7)}.`);
		process.exit(0);
	}
	const force = args.includes("--force");
	const quiet = args.includes("--quiet");
	const result = syncPlugin({ force });
	if (!quiet) {
		console.log(JSON.stringify(result, null, 2));
	} else if (result.updated.length > 0 || result.removed.length > 0) {
		process.stderr.write(
			`[dotz-core] Antigravity plugin synced (${result.commit.slice(0, 7)}): ${result.updated.length} updated, ${result.removed.length} removed.\n`,
		);
	}
	if (result.driftedCoreFiles.length > 0) {
		process.stderr.write(
			`[dotz-core] Core rule files changed upstream (${result.driftedCoreFiles.join(", ")}). Review your plugin core rules, then run: gate-ctl.ts ack-core\n`,
		);
	}
}

if (import.meta.main) main();
