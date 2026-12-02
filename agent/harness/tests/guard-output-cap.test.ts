import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard from "../../extensions/orchestrator-guard.ts";
import { CAP_CHARS } from "../guard/output-cap.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;

const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR"] as const;

let saved: Record<string, string | undefined> = {};
let sandbox = "";

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-output-cap-"));
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

function loadGuard() {
	const handlers = new Map<string, Handler[]>();
	orchestratorGuard({
		setLabel() {},
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		sendMessage() {},
		sendUserMessage() {},
	});
	return async (event: Fields, ctx: Fields): Promise<string> => {
		let content = event.content;
		for (const handler of handlers.get("tool_result") ?? []) {
			const patched = (await handler({ ...event, content }, ctx)) as { content?: unknown } | undefined;
			if (patched?.content) content = patched.content;
		}
		return (content as (Fields | null)[]).map(block => String(block?.text ?? "")).join("\n");
	};
}

const worker: Fields = { agent: { kind: "sub", id: "W1" } };
const main: Fields = { agent: { kind: "main", id: "main" } };

const lines = (count: number, width = 49) => Array.from({ length: count }, (_, i) => `${String(i).padStart(6, "0")} ${"x".repeat(width)}`).join("\n");
const textOfSize = (chars: number) => lines(Math.ceil(chars / 56)).slice(0, chars);
const result = (toolName: string, text: string, input: Fields = {}, details?: Fields): Fields => ({ toolName, toolCallId: `${toolName}-1`, input, content: [{ type: "text", text }], details, isError: false });

describe("worker tool result cap", () => {
	test("a worker's 100K bash result keeps head and tail around a marker naming the dropped chars and the spill file", async () => {
		const emit = loadGuard();
		const text = textOfSize(100_000);
		const out = await emit(result("bash", text, { command: "git diff" }), worker);
		const dropped = /\[orchestrator-guard: (\d+) chars of 100000 left out here; full output: (\S+\.txt) \(read it there in ranges\)/.exec(out);
		expect(dropped).not.toBeNull();
		const droppedChars = Number(dropped?.[1]);
		expect(out.length).toBeLessThan(CAP_CHARS + 1000);
		expect(out.startsWith(text.slice(0, 1000))).toBe(true);
		expect(out.endsWith(text.slice(-1000))).toBe(true);
		expect(droppedChars).toBeGreaterThan(70_000);
		const file = String(dropped?.[2]);
		expect(file.startsWith(join(sandbox, "state"))).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(text);
	});

	test("the same oversized result is cut to byte-identical text every time", async () => {
		const emit = loadGuard();
		const event = result("bash", textOfSize(100_000));
		expect(await emit(event, worker)).toBe(await emit(event, worker));
		expect(readdirSync(join(sandbox, "state", "output-cap")).filter(name => name.endsWith(".txt"))).toHaveLength(1);
	});

	test("a main session's oversized result is untouched", async () => {
		const emit = loadGuard();
		const text = textOfSize(100_000);
		expect(await emit(result("bash", text), main)).toBe(text);
		expect(await emit(result("grep", text, { pattern: "x" }), main)).toBe(text);
		expect(existsSync(join(sandbox, "state", "output-cap"))).toBe(false);
	});

	test("a result at or under its cap is identical", async () => {
		const emit = loadGuard();
		for (const tool of ["bash", "eval", "grep", "glob", "find"]) {
			const text = textOfSize(CAP_CHARS);
			expect(await emit(result(tool, text, { path: "a.ts" }), worker)).toBe(text);
		}
		expect(existsSync(join(sandbox, "state", "output-cap"))).toBe(false);
	});

	test("grep over the generic cap is cut at a line with a narrowing hint", async () => {
		const emit = loadGuard();
		const text = textOfSize(CAP_CHARS * 2);
		const out = await emit(result("grep", text, { pattern: "x" }), worker);
		const [kept, marker] = out.split("\n[orchestrator-guard: ");
		expect(kept.length).toBeLessThanOrEqual(CAP_CHARS);
		expect(text.startsWith(kept)).toBe(true);
		expect(marker).toContain(`of ${text.length} chars; narrow the pattern or path`);
	});

	test("a worker's read is left to omp's own 50 KiB cut", async () => {
		const emit = loadGuard();
		const big = textOfSize(CAP_CHARS * 2);
		expect(await emit(result("read", big, { path: "src/a.ts" }), worker)).toBe(big);
	});

	test("a result omp already truncated (details.meta.truncation) is not cut a second time", async () => {
		const emit = loadGuard();
		const text = textOfSize(CAP_CHARS * 2);
		expect(await emit(result("bash", text, {}, { meta: { truncation: { artifactId: "7" } } }), worker)).toBe(text);
	});

	test("tools outside the cap list pass through", async () => {
		const emit = loadGuard();
		const text = textOfSize(CAP_CHARS * 2);
		expect(await emit(result("task", text), worker)).toBe(text);
		expect(await emit(result("web_search", text), worker)).toBe(text);
	});

	test("images and other blocks keep their place after the cut text", async () => {
		const handlers: Handler[] = [];
		orchestratorGuard({ setLabel() {}, on: (name: string, handler: Handler) => name === "tool_result" && handlers.push(handler), registerCommand() {}, sendMessage() {}, sendUserMessage() {} });
		const image = { type: "image", data: "AAAA", mimeType: "image/png" };
		const event = { ...result("bash", textOfSize(50_000)), content: [{ type: "text", text: textOfSize(50_000) }, image] };
		let patched: Fields[] | undefined;
		for (const handler of handlers) patched = ((await handler(event, worker)) as { content?: Fields[] } | undefined)?.content ?? patched;
		expect(patched?.[1]).toEqual(image);
		expect(String(patched?.[0].text).length).toBeLessThan(CAP_CHARS + 1000);
	});

	test("a spill file that cannot be written still gives the capped result, with a narrowing hint instead of a path", async () => {
		writeFileSync(join(sandbox, "state"), "not a directory");
		const emit = loadGuard();
		const text = textOfSize(100_000);
		const out = await emit(result("bash", text), worker);
		expect(out.length).toBeLessThan(CAP_CHARS + 1000);
		expect(out).toContain("chars of 100000 left out here; rerun narrower");
		expect(out).not.toContain("full output:");
	});

	test("a malformed event never breaks the result", async () => {
		const emit = loadGuard();
		const odd: Fields = { toolName: "bash", input: null, content: [null, { type: "text", text: 5 }, { type: "text", text: textOfSize(50_000) }], details: "x" };
		expect(await emit(odd, worker)).toContain("left out here");
		const none: Fields = { toolName: undefined, content: "plain" };
		expect(await emit({ ...none, content: [{ type: "text", text: "ok" }] }, worker)).toBe("ok");
	});
});
