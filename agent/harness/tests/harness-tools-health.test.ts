import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardHealth, setupStatus } from "../../extensions/harness-tools.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "guard-health-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const toolResult = (toolName: string, text: string) => JSON.stringify({ type: "message", message: { role: "toolResult", toolName, content: [{ type: "text", text }] } });

test("source code that quotes the task-result tag is not counted as an unparsed result", () => {
	writeFileSync(
		join(dir, "s.jsonl"),
		[
			toolResult("wait", '<task-result id="Alpha" agent="task" status="completed">\ndone\n</task-result>'),
			toolResult("read", 'const GUARD_TASK_RESULT = /<task-result\\b[^>]*\\bid="([^"]+)"/g;\nif (!text.includes("<task-result")) continue;'),
			toolResult("bash", "settles `<task-result id status>` blocks"),
		].join("\n"),
	);
	expect(guardHealth(dir).problems).toEqual([]);
});

test("a wait result in a changed task-result format is reported", () => {
	writeFileSync(join(dir, "s.jsonl"), toolResult("wait", '<task-result name="Alpha" state="completed">\ndone\n</task-result>'));
	expect(guardHealth(dir).problems).toEqual(["omp task-result format changed: the guard parses 0 of 1 results, so output trimming and worker state tracking are partly off"]);
});

test("a harness deployed after this process loaded is a problem until the session restarts", () => {
	expect(setupStatus("45e418aa7f", "2418e5ac4c")).toEqual({
		info: "harness setup: 2418e5a (this session runs 45e418a)",
		problem: "the deployed harness 2418e5a is not loaded: this session still runs 45e418a; call session_restart",
	});
	expect(setupStatus("2418e5ac4c", "2418e5ac4c")).toEqual({ info: "harness setup: 2418e5a" });
});

async function driveHarnessTools(host: string | undefined) {
	const saved = process.env.HARNESS_AGENT_HOME;
	if (host === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = host;
	try {
		const mod = await import(`../../extensions/harness-tools.ts?host=${host === undefined ? "none" : "set"}`);
		const handlers: Record<string, (args: unknown, ctx: object) => Promise<void>> = {};
		let onStart: ((e: unknown, ctx: object) => Promise<void>) | undefined;
		const noop = () => ({});
		const schema: object = new Proxy(noop, { get: () => () => schema, apply: () => schema });
		const zod = { object: () => schema, number: () => schema, boolean: () => schema };
		mod.default({ zod, on: (_: string, h: typeof onStart) => (onStart = h), registerCommand: (n: string, c: { handler: (typeof handlers)[string] }) => (handlers[n] = c.handler), registerTool: noop, sendUserMessage: noop });
		const notes: string[] = [];
		const ctx = { agent: { kind: "main" }, cwd: process.cwd(), ui: { notify: (t: string) => notes.push(t) }, sessionManager: {} };
		await onStart?.({}, ctx);
		await handlers["token-audit"]?.("1", ctx);
		await handlers.doctor?.("", ctx);
		return notes;
	} finally {
		if (saved === undefined) delete process.env.HARNESS_AGENT_HOME;
		else process.env.HARNESS_AGENT_HOME = saved;
	}
}

test("host copy: no automatic audit, /token-audit refuses, doctor skips the session walk", async () => {
	const notes = await driveHarnessTools(mkdtempSync(join(tmpdir(), "host-")));
	const text = notes.join("\n");
	expect(text).not.toContain("scanning");
	expect(text).toContain("not available in a host copy");
	expect(text).toContain("large session check skipped");
	expect(text).not.toContain("large session file:");
}, 60_000);
