import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ackCoreRules, syncPlugin } from "../sync.ts";

const ADAPTER = resolve(import.meta.dir, "..", "..");

let tempRoot = "";
let srcRepo = "";
let dstPlugin = "";
let pluginData = "";

function git(...args: string[]): void {
	execFileSync("git", ["-C", srcRepo, ...args], { stdio: "ignore" });
}

function writeFile(root: string, rel: string, content: string): void {
	const full = join(root, rel);
	mkdirSync(resolve(full, ".."), { recursive: true });
	writeFileSync(full, content, "utf8");
}

function commitAll(msg: string): void {
	git("add", "-A");
	git("commit", "-q", "-m", msg);
}

beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "agy-sync-test-"));
	srcRepo = join(tempRoot, "repo");
	dstPlugin = join(tempRoot, "plugin");
	pluginData = join(tempRoot, "data");
	mkdirSync(srcRepo, { recursive: true });
	mkdirSync(dstPlugin, { recursive: true });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");

	writeFile(srcRepo, "agent/AGENTS.md", "# Core\n- rule 1\n");
	writeFile(srcRepo, "agent/RULES.md", "# Rules\n- worker rule\n");
	writeFile(
		srcRepo,
		"agent/rules/typescript.md",
		'---\ndescription: "TS"\ncondition: ".*"\nscope: "tool:edit(*.ts), tool:write(*.ts), tool:edit(*.tsx), tool:write(*.tsx)"\ninterruptMode: "never"\nrepeatMode: "once"\n---\nUse bun.\n',
	);
	writeFile(
		srcRepo,
		"agent/rules/tests.md",
		'---\ndescription: "Tests"\ncondition: ".*"\nscope: "tool:edit(*.test.*), tool:write(*.test.*)"\ninterruptMode: "never"\nrepeatMode: "once"\n---\nNever weaken assertions.\n',
	);
	writeFile(
		srcRepo,
		"agent/agents/reviewer.md",
		'---\nname: reviewer\ndescription: Read-only code reviewer.\ntools: read, grep, glob\nmodel: "@task"\n---\nReview body.\n',
	);
	writeFile(
		srcRepo,
		"agent/agents/worker.md",
		'---\nname: worker\ndescription: General worker.\nmodel: "@plan"\n---\nWorker body.\n',
	);
	writeFile(
		srcRepo,
		"agent/skills/how/SKILL.md",
		'---\nname: how\ndisable-model-invocation: true\ndescription: "Explain subsystem"\n---\nRead code.\n',
	);
	writeFile(srcRepo, "agent/skills/how/test/how.test.ts", "// should be excluded\n");
	writeFile(
		srcRepo,
		"agent/skills/principle-fix-root-causes/SKILL.md",
		'---\nname: principle-fix-root-causes\ndisable-model-invocation: true\ndescription: "Fix root causes"\n---\nAlways fix root causes.\n',
	);
	writeFile(dstPlugin, "skills/harness-ctl/SKILL.md", "---\nname: harness-ctl\ndescription: preserved\n---\n");
	commitAll("initial");
});

afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

describe("syncPlugin", () => {
	test("syncs skills, principles, agents, glob rules; skips when HEAD unchanged; detects core drift and clears on ack", () => {
		const first = syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		expect(first.skipped).toBe(false);
		expect(first.driftedCoreFiles).toEqual([]);
		expect(existsSync(join(dstPlugin, "skills/how/SKILL.md"))).toBe(true);
		expect(existsSync(join(dstPlugin, "skills/how/test/how.test.ts"))).toBe(false);
		expect(readFileSync(join(dstPlugin, "skills/how/SKILL.md"), "utf8")).not.toContain("disable-model-invocation");
		expect(existsSync(join(dstPlugin, "skills/harness-ctl/SKILL.md"))).toBe(true);
		expect(readFileSync(join(dstPlugin, "skills/principles/SKILL.md"), "utf8")).toContain("principle-fix-root-causes");
		expect(readFileSync(join(dstPlugin, "skills/principles/references/principle-fix-root-causes.md"), "utf8")).toContain("Always fix root causes.");

		const tsRule = readFileSync(join(dstPlugin, "rules/typescript.md"), "utf8");
		expect(tsRule).toContain('trigger: glob\nglobs: "**/*.ts, **/*.tsx"');
		expect(tsRule).toContain("Use bun.");

		const testRule = readFileSync(join(dstPlugin, "rules/tests.md"), "utf8");
		expect(testRule).toContain("Never weaken assertions.");

		const reviewer = readFileSync(join(dstPlugin, "agents/reviewer.md"), "utf8");
		expect(reviewer).toContain("subagent: true\nmainAgent: false\ntools: [read_file]");
		expect(reviewer).toContain("Review body.");
		const worker = readFileSync(join(dstPlugin, "agents/worker.md"), "utf8");
		expect(worker).toContain("tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]");

		// Second run on same HEAD is a fast no-op
		const second = syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		expect(second.skipped).toBe(true);
		expect(second.updated).toEqual([]);

		// Upstream commit: edit a skill, add a skill, delete a skill, and modify AGENTS.md
		writeFile(srcRepo, "agent/skills/why/SKILL.md", '---\nname: why\ndisable-model-invocation: true\ndescription: "Why"\n---\nExplain why.\n');
		rmSync(join(srcRepo, "agent/skills/how"), { recursive: true, force: true });
		writeFile(srcRepo, "agent/AGENTS.md", "# Core\n- rule 1\n- rule 2\n");
		commitAll("update skills and core rule");

		const third = syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		expect(third.skipped).toBe(false);
		expect(existsSync(join(dstPlugin, "skills/why/SKILL.md"))).toBe(true);
		expect(existsSync(join(dstPlugin, "skills/how"))).toBe(false);
		expect(existsSync(join(dstPlugin, "skills/harness-ctl/SKILL.md"))).toBe(true);
		expect(third.driftedCoreFiles).toEqual(["agent/AGENTS.md"]);

		// SessionStart injects drift warning while unacknowledged
		const out = execFileSync(process.execPath, [join(ADAPTER, "hooks", "session-start.ts")], {
			cwd: ADAPTER,
			input: JSON.stringify({ conversationId: "s-drift", cwd: srcRepo }),
			encoding: "utf8",
			env: { ...process.env, PLUGIN_ROOT: dstPlugin, PLUGIN_DATA: pluginData, AGY_HARNESS_REPO: srcRepo },
		});
		const parsed = JSON.parse(out.trim()) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
		expect(parsed.injectSteps?.[0]?.systemMessage.systemMessage).toContain("agent/AGENTS.md");

		// Acknowledging clears drift
		const acked = ackCoreRules({ sourceRepo: srcRepo, pluginData });
		expect(acked.driftedCoreFiles).toEqual([]);
		const fourth = syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		expect(fourth.skipped).toBe(true);
		expect(fourth.driftedCoreFiles).toEqual([]);
	});

	test("home/AGENTS.md is not a core rule file: a state that still records it reports no drift", () => {
		writeFile(pluginData, "sync-state.json", JSON.stringify({ version: 1, commit: "old", syncedAt: "", coreRuleHashes: { "home/AGENTS.md": "x" }, driftedCoreFiles: ["home/AGENTS.md"] }));
		expect(syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData }).driftedCoreFiles).toEqual([]);
		expect(syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData }).skipped).toBe(true);
	});

	test("handles zero bundled skills and zero agents cleanly and prunes stale synced copies", () => {
		syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		rmSync(join(srcRepo, "agent/skills"), { recursive: true, force: true });
		rmSync(join(srcRepo, "agent/agents"), { recursive: true, force: true });
		commitAll("remove bundled skills and agents");

		const res = syncPlugin({ sourceRepo: srcRepo, pluginRoot: dstPlugin, pluginData });
		expect(res.skipped).toBe(false);
		expect(existsSync(join(dstPlugin, "skills/how"))).toBe(false);
		expect(existsSync(join(dstPlugin, "skills/harness-ctl/SKILL.md"))).toBe(true);
		expect(existsSync(join(dstPlugin, "agents/reviewer.md"))).toBe(false);
		expect(existsSync(join(dstPlugin, "rules/typescript.md"))).toBe(true);
	});
});
