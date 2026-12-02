import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "token-audit.ts");
const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const CONFIG = [
	"modelRoles:",
	"  default: anthropic/claude-opus-5-5:medium",
	"  plan: anthropic/claude-fable-5-2:high",
	"  deep: anthropic/claude-fable-5-2:xhigh",
	"  advisor: anthropic/claude-fable-5-2:high",
	"  task: anthropic/claude-sonnet-5-5:high",
	"",
].join("\n");
const NO_FABLE_CONFIG = "modelRoles:\n  default: anthropic/claude-opus-5-5:medium\n  deep: anthropic/claude-opus-5-5:xhigh\n";
const fableWorker = () => {
	writeFileSync(join(agent, "config.yml"), NO_FABLE_CONFIG);
	session(workerFile, [turn(FABLE, now())]);
};

let home = "";
let agent = "";
let sessions = "";
let logs = "";

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "token-audit-")));
	agent = join(home, "agent");
	sessions = join(agent, "sessions");
	logs = join(home, "logs");
	mkdirSync(join(sessions, "--proj--"), { recursive: true });
	mkdirSync(join(home, "bin"));
	writeFileSync(join(home, "bin", "ovnfs"), '#!/bin/sh\ncat "$FAKE_OVNFS_ROWS"\n');
	chmodSync(join(home, "bin", "ovnfs"), 0o755);
	writeFileSync(join(home, "ovnfs-rows.json"), JSON.stringify({ checkouts: [] }));
	writeFileSync(join(agent, "config.yml"), CONFIG);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

type Usage = { totalTokens: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number; cacheRead: number; cacheWrite: number; input: number } };
const baseUsage: Usage = { totalTokens: 12_000, input: 1000, output: 500, cacheRead: 10_000, cacheWrite: 500, cost: { total: 1, cacheRead: 0.1, cacheWrite: 0.2, input: 0.1 } };

function turn(model: string, at: number, usage: Usage = baseUsage) {
	const timestamp = new Date(at).toISOString();
	return { type: "message", timestamp, message: { role: "assistant", provider: "anthropic", model, stopReason: "stop", usage, content: [{ type: "text", text: "ok" }] } };
}

function rewrite(model: string, at: number, writeCost: number) {
	return turn(model, at, { totalTokens: 61_000, input: 1000, output: 0, cacheRead: 0, cacheWrite: 60_000, cost: { total: writeCost, cacheRead: 0, cacheWrite: writeCost, input: 0 } });
}

function costed(model: string, at: number, total: number) {
	return turn(model, at, { ...baseUsage, cost: { ...baseUsage.cost, total } });
}

function level(thinkingLevel: string, at: number) {
	return { type: "thinking_level_change", timestamp: new Date(at).toISOString(), thinkingLevel };
}

function session(rel: string, entries: object[]) {
	const file = join(sessions, "--proj--", rel);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
}

function audit(...flags: string[]) {
	const run = Bun.spawnSync([process.execPath, SCRIPT, "--root", sessions, "--logs", logs, "--hours", "24", ...(flags.includes("--lang") ? [] : ["--lang", "ko"]), ...flags], { env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`, FAKE_OVNFS_ROWS: join(home, "ovnfs-rows.json") } });
	const out = run.stdout.toString();
	const result = JSON.parse(out.split("\n").find(l => l.startsWith("RESULT "))?.slice(7) ?? "{}");
	return { out, result, code: run.exitCode, err: run.stderr.toString() };
}

function report(): string {
	const file = readdirSync(logs).find(f => f.endsWith(".md")) ?? "";
	return readFileSync(join(logs, file), "utf8");
}

function tree(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? tree(join(dir, e.name)).map(p => `${e.name}/${p}`) : [e.name]));
}

const now = () => Date.now() - 60_000;
const advisorFile = "2026-11-18T01-00-00-000Z_aaaaaaaa/__advisor.jsonl";
const workerFile = "2026-11-18T01-00-00-000Z_bbbbbbbb/task-1.jsonl";
const mainFile = "2026-11-18T01-00-00-000Z_cccccccc.jsonl";

test("a Fable advisor session that the config assigns to the advisor role is not flagged", () => {
	session(advisorFile, [turn(FABLE, now()), turn(FABLE, now())]);
	const r = audit();
	expect(r.err).toBe("");
	expect(r.result.sessions).toBe(1);
	expect(r.result.flags).toBe(0);
	expect(r.out).not.toContain("비싼 모델");
});

test("a Fable worker is flagged when no advisor, plan or deep role configures Fable", () => {
	writeFileSync(join(agent, "config.yml"), NO_FABLE_CONFIG);
	session(workerFile, [turn(OPUS, now()), turn(FABLE, now())]);
	const r = audit();
	expect(r.result.flags).toBe(1);
	expect(r.out).toContain("비싼 모델");
	expect(report()).toContain("Fable/Mythos 응답 1회");
});

test("a Mythos worker is flagged like a Fable one when no advisor, plan or deep role configures Mythos", () => {
	writeFileSync(join(agent, "config.yml"), NO_FABLE_CONFIG);
	session(workerFile, [turn(OPUS, now()), turn("claude-mythos-5-2", now())]);
	const r = audit();
	expect(r.result.flags).toBe(1);
	expect(r.out).toContain("비싼 모델");
});

test("--lang en writes the summary and the report in English, with the same numbers", () => {
	writeFileSync(join(agent, "config.yml"), NO_FABLE_CONFIG);
	session(workerFile, [turn(OPUS, now()), turn(FABLE, now())]);
	const r = audit("--lang", "en");
	expect(r.result.flags).toBe(1);
	expect(r.out).toContain("expensive model");
	expect(r.out).not.toMatch(/[\uAC00-\uD7A3]/);
	expect(report()).toContain("1 Fable/Mythos replies");
	expect(report()).not.toMatch(/[\uAC00-\uD7A3]/);
});

test("a deep-reviewer worker on the configured Fable deep role at max effort is not flagged", () => {
	session(workerFile, [level("max", now()), turn(FABLE, now()), turn(FABLE, now())]);
	const r = audit();
	expect(r.result.flags).toBe(0);
	expect(r.out).not.toContain("비싼 모델");
});

test("a main session on a model the config assigns to plan or deep is not flagged", () => {
	session(mainFile, [level("xhigh", now()), turn(FABLE, now())]);
	const r = audit();
	expect(r.result.flags).toBe(0);
	expect(r.out).not.toContain("비싼 모델");
});

test("max/xhigh turns on a worker are a warning, on a main session a note", () => {
	session(workerFile, [level("xhigh", now()), ...Array.from({ length: 5 }, () => turn("claude-sonnet-5-5", now()))]);
	session(mainFile, [level("max", now()), turn(OPUS, now()), turn(OPUS, now())]);
	const r = audit();
	expect(report()).toContain("경고 [비싼 모델] proj worker bbbbbbbb/task-1");
	expect(report()).toContain("max/xhigh 생각 수준 5턴");
	expect(report()).toContain("참고 [비싼 모델] proj cccccccc");
	expect(report()).toContain("max/xhigh 생각 수준 2턴");
	expect(r.result.flags).toBe(1);
	expect(r.result.notes).toBe(1);
});

test("a worker at max is a warning with its dollars and turns, a worker at high is not", () => {
	const maxFile = "2026-11-18T01-00-00-000Z_bbbbbbbb/task-max.jsonl";
	const highFile = "2026-11-18T01-00-00-000Z_bbbbbbbb/task-high.jsonl";
	session(maxFile, [level("max", now()), ...Array.from({ length: 3 }, () => turn("claude-sonnet-5-5", now()))]);
	session(highFile, [level("high", now()), ...Array.from({ length: 2 }, () => turn("claude-sonnet-5-5", now()))]);
	const r = audit("--lang", "en");
	const text = report();
	expect(r.result.flags).toBe(1);
	expect(r.result.notes).toBe(0);
	expect(text).toContain("### Warning [expensive model] proj worker bbbbbbbb/task-max");
	expect(text).toContain("3 turns at max/xhigh thinking level ($3.00");
	expect(text).not.toContain("[expensive model] proj worker bbbbbbbb/task-high");
	expect(text).toContain("Warning: workers at max: 1 workers, 3 turns, $3.00");
	expect(text).not.toContain("workers at high");
	expect(text).toContain("Worker cost by effort level: max $3.00 (1 workers, 3 turns), high $2.00 (1 workers, 2 turns)");
});

test("the cause table splits cost by kind and cache-rewrite cost by cause, in both languages", () => {
	const t0 = Date.now() - 3 * 3600e3;
	const gap = (n: number) => t0 + n * 1000;
	session(mainFile, [
		costed("claude-sonnet-5-5", gap(0), 1),
		{ type: "compaction", timestamp: new Date(gap(1)).toISOString() },
		rewrite("claude-sonnet-5-5", gap(2), 1),
		{ type: "custom", customType: "session_exit", timestamp: new Date(gap(3)).toISOString() },
		rewrite("claude-sonnet-5-5", gap(4), 2),
		{ type: "model_change", timestamp: new Date(gap(5)).toISOString(), provider: "anthropic", modelId: "claude-sonnet-5-5" },
		rewrite("claude-sonnet-5-5", gap(6), 3),
		rewrite("claude-sonnet-5-5", gap(6) + 600e3, 4),
		rewrite("claude-sonnet-5-5", gap(6) + 601e3, 5),
	]);
	session(workerFile, [costed("claude-sonnet-5-5", now(), 2)]);
	session(advisorFile, [costed(FABLE, now(), 7)]);
	const en = audit("--lang", "en");
	expect(en.err).toBe("");
	const text = report();
	expect(text).toContain("Cost by kind: workers $2.00, main $16.00, advisor $7.00");
	expect(text).toContain("Cache rewrite cost by cause: compaction $1.00, restart/resume $2.00, model change $3.00, gap over TTL $4.00, unexplained $5.00");
	const ko = audit("--lang", "ko");
	expect(ko.err).toBe("");
	expect(report()).toContain("종류별 비용: 워커 $2.00, 메인 $16.00, 어드바이저 $7.00");
	expect(report()).toContain("캐시 재작성 비용 (원인별): 압축 $1.00, 재시작/재개 $2.00, 모델 변경 $3.00, TTL 초과 공백 $4.00, 원인 불명 $5.00");
});

test("the report prints each current figure next to the baseline figure scaled to the window length", () => {
	const baseline = join(home, "baseline.json");
	writeFileSync(baseline, JSON.stringify({ windowEnd: "2026-11-18T14:30:00Z", hours: 48, cost: { total: 400, workers: 100, main: 200, advisor: 100 }, workerMaxLevel: { workers: 10, cost: 60 } }));
	session(workerFile, [level("max", now()), costed("claude-sonnet-5-5", now(), 3)]);
	audit("--lang", "en", "--baseline", baseline);
	const lines = report().split("\n");
	expect(lines.find(l => l.startsWith("- workers:"))).toContain("now $3.00 · baseline $50.00 (baseline $100.00 over 48h, scaled to 24h)");
	expect(lines.find(l => l.startsWith("- total:"))).toContain("now $3.00 · baseline $200.00");
	expect(lines.find(l => l.startsWith("- workers at max/xhigh:"))).toContain("now 1 workers, $3.00 · baseline 5.0 workers, $30.00");
});

test("without --baseline and with no default baseline file, the audit succeeds and notes no baseline", () => {
	session(workerFile, [costed("claude-sonnet-5-5", now(), 3)]);
	const r = audit("--lang", "en");
	expect(r.err).toBe("");
	expect(report()).toContain("- no usable baseline file");
});

test("--dry prints the report but writes no report file and no history", () => {
	fableWorker();
	const r = audit("--dry");
	expect(r.out).toContain("# 토큰 누수 점검");
	expect(r.out).toContain("비싼 모델");
	expect(existsSync(logs)).toBe(false);
	expect(tree(home).filter(p => /token-audit/.test(p))).toEqual([]);
});

test("--if-due runs when no history exists and a second run within 20 h is skipped without touching the history", () => {
	fableWorker();
	const first = audit("--if-due");
	expect(first.result.skipped).toBeUndefined();
	expect(first.result.flags).toBe(1);
	const history = join(logs, "token-audit.json");
	const written = readFileSync(history, "utf8");
	const mtime = statSync(history).mtimeMs;
	const second = audit("--if-due");
	expect(second.result.skipped).toBe(true);
	expect(second.result.flags).toBe(0);
	expect(readFileSync(history, "utf8")).toBe(written);
	expect(statSync(history).mtimeMs).toBe(mtime);
});

test("--if-due runs again once the last run is older than 20 h", () => {
	fableWorker();
	audit("--if-due");
	const history = join(logs, "token-audit.json");
	const stale = { ...JSON.parse(readFileSync(history, "utf8")), updated: new Date(Date.now() - 21 * 3600e3).toISOString() };
	writeFileSync(history, JSON.stringify(stale));
	const again = audit("--if-due");
	expect(again.result.skipped).toBeUndefined();
	expect(again.result.flags).toBe(1);
});

const projectRows = (report: string): string[] => {
	const section = report.split("## Per project (by tokens)")[1]?.split("\n## ")[0] ?? "";
	return section.split("\n").filter(line => line.startsWith("- "));
};

function slotSession(slot: string, id: string): void {
	const file = join(sessions, `-${slot}`, `2026-11-18T01-00-00-000Z_${id}.jsonl`);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${[{ type: "session", version: 3, id, timestamp: new Date(now()).toISOString(), cwd: join(home, "checkouts", slot) }, turn(OPUS, now())].map(e => JSON.stringify(e)).join("\n")}\n`);
}

function twoSlots(listed: readonly number[]): void {
	const folder = join(home, "code", "proj");
	mkdirSync(folder, { recursive: true });
	const checkouts = [1, 2].map(n => ({ name: `main-proj-${n}`, path: join(home, "checkouts", `main-proj-${n}`), source: folder }));
	for (const row of checkouts) mkdirSync(row.path, { recursive: true });
	writeFileSync(join(home, "ovnfs-rows.json"), JSON.stringify({ checkouts: checkouts.filter((_row, index) => listed.includes(index + 1)) }));
	slotSession("main-proj-1", "aaaaaaa1");
	slotSession("main-proj-2", "aaaaaaa2");
}

test("sessions whose cwds are slots 1 and 2 of one folder are one row of the per-project section, labelled by the folder", () => {
	twoSlots([1, 2]);
	const r = audit("--lang", "en");
	expect(r.code).toBe(0);
	expect(r.err).toBe("");
	expect(r.result.sessions).toBe(2);
	expect(projectRows(report())).toEqual([expect.stringMatching(/^- ~\/code\/proj: 2 sessions, /)]);
});

test("a slot ovnfs no longer lists keeps its own path as its project", () => {
	twoSlots([1]);
	const r = audit("--lang", "en");
	expect(r.code).toBe(0);
	expect(projectRows(report()).map(row => row.split(":")[0]).sort()).toEqual(["- ~/checkouts/main-proj-2", "- ~/code/proj"]);
});

test("when ovnfs fails the audit still succeeds and each slot keeps its own path", () => {
	twoSlots([1, 2]);
	rmSync(join(home, "ovnfs-rows.json"));
	const r = audit("--lang", "en");
	expect(r.code).toBe(0);
	expect(r.result.sessions).toBe(2);
	expect(r.err).toContain("ovnfs listing failed");
	expect(projectRows(report()).map(row => row.split(":")[0]).sort()).toEqual(["- ~/checkouts/main-proj-1", "- ~/checkouts/main-proj-2"]);
});

test("the audit asks ovnfs once however many sessions it reads", () => {
	twoSlots([1, 2]);
	writeFileSync(join(home, "bin", "ovnfs"), '#!/bin/sh\necho x >> "$FAKE_OVNFS_ROWS.calls"\ncat "$FAKE_OVNFS_ROWS"\n');
	audit("--lang", "en");
	expect(readFileSync(join(home, "ovnfs-rows.json.calls"), "utf8")).toBe("x\n");
});
