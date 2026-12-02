import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard, { type BlockRow } from "../../extensions/orchestrator-guard.ts";
import { parseRows } from "../guard-blocks.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;
interface Verdict {
	block?: boolean;
	reason?: string;
}

const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_WORKER_ENV", "DOTZ_LANE"] as const;

let saved: Record<string, string | undefined> = {};
let sandbox = "";
let cwd = "";
let sessionFile = "";

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-followups-"));
	cwd = join(sandbox, "proj");
	mkdirSync(cwd);
	sessionFile = join(sandbox, "sessions", "proj", "s1.jsonl");
	mkdirSync(join(sandbox, "sessions", "proj", "s1"), { recursive: true });
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	process.env.ORCH_GUARD_WORKER_ENV = join(sandbox, "worker-env.sh");
	delete process.env.DOTZ_LANE;
	writeFileSync(join(sandbox, "worker-env.sh"), "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n");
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
	const messages: string[] = [];
	orchestratorGuard({
		setLabel() {},
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		sendMessage(message: Fields) {
			messages.push(String(message.content));
		},
		sendUserMessage() {},
	});
	const emit = async (name: string, event: Fields, ctx: Fields): Promise<Verdict | undefined> => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
		return result as Verdict | undefined;
	};
	return { emit, messages };
}

const ctxOf = (kind: "main" | "sub", id = "S1"): Fields => ({
	agent: { kind, id },
	cwd,
	sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile },
	hasUI: false,
	ui: { notify() {} },
});
const bash = (command: string, toolCallId: string): Fields => ({ toolName: "bash", input: { command }, toolCallId });
const spawned = (id: string): Fields => ({
	toolName: "task",
	input: { tasks: [{ task: "Fix a.ts.\nAcceptance: bun test passes" }] },
	toolCallId: `spawn-${id}`,
	content: [{ type: "text", text: `Spawned agent \`${id}\` (job \`j-${id}\`)` }],
	isError: false,
});
const rows = (): BlockRow[] => {
	const file = join(process.env.ORCH_GUARD_LOG_DIR ?? "", "guard-blocks.jsonl");
	return existsSync(file) ? parseRows(readFileSync(file, "utf8")) : [];
};
const finishedFile = (id: string) => writeFileSync(join(sandbox, "sessions", "proj", "s1", `${id}.md`), "done\n");

describe("evidence manifests", () => {
	for (const kind of ["main", "sub"] as const) {
		test(`a ${kind} session cannot write a manifest by tool or command, and a driver run passes`, async () => {
			const guard = loadGuard();
			const ctx = ctxOf(kind);
			const manifest = ".omp/verify/runs/r1/feat/manifest.json";
			const refused = [
				["write", { path: manifest, content: "{}" }],
				["edit", { path: manifest, input: "" }],
				["edit", { i: "x", input: `[${manifest}#AB12]\nPUT 1*:\n+{}` }],
				["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [manifest] }],
				["bash", { command: `echo '{}' > ${manifest}` }],
				["bash", { command: "bun ~/.omp/agent/harness/gate/evidence.ts manifest --repo . --feature f --run .omp/verify/runs/r1" }],
				["bash", { command: `cp /tmp/m.json ${manifest}` }],
			] as const;
			for (const [index, [tool, input]] of refused.entries()) {
				const verdict = await guard.emit("tool_call", { toolName: tool, input, toolCallId: `e${index}` }, ctx);
				expect({ tool, input, block: verdict?.block }).toEqual({ tool, input, block: true });
				expect(verdict?.reason).toContain("verify 드라이버");
			}
			expect(rows().map(row => row.phase)).toEqual(refused.map(() => "evidence-write-block"));
			expect(rows()[4].agentKind).toBe(kind);

			const allowed = [bash("sh .omp/skills/verify-x/drive.sh r1", "a1"), bash(`jq .tree ${manifest}`, "a2"), { toolName: "write", input: { path: "notes.md", content: "x" }, toolCallId: "a3" }];
			for (const event of allowed) expect((await guard.emit("tool_call", event, ctx))?.block).toBeUndefined();
			expect(rows()).toHaveLength(refused.length);
		});
	}
});

describe("a worker whose result file exists", () => {
	test("is no longer listed as running in the state reminder", async () => {
		const guard = loadGuard();
		const main = ctxOf("main");
		await guard.emit("tool_result", spawned("Alpha"), main);
		await guard.emit("tool_result", spawned("Beta"), main);
		await guard.emit("session_compact", {}, main);
		expect(guard.messages.at(-1)).toContain("- Alpha: running");

		finishedFile("Alpha");
		await guard.emit("session_compact", {}, main);
		expect(guard.messages).toHaveLength(2);
		expect(guard.messages[1]).toContain("- Beta: running");
		expect(guard.messages[1]).not.toContain("Alpha");
	});

	test("no longer makes sleep-then-read a polling block, while an unfinished worker still does", async () => {
		const guard = loadGuard();
		const main = ctxOf("main");
		await guard.emit("tool_result", spawned("Alpha"), main);
		const refused = await guard.emit("tool_call", bash("sleep 5 && cat x", "p1"), main);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("blocking wait");

		finishedFile("Alpha");
		expect((await guard.emit("tool_call", bash("sleep 5 && cat x", "p2"), main))?.block).toBeUndefined();
		expect(rows().map(row => row.phase)).toEqual(["polling-block"]);
	});

	test("is left running when the session has no file to look in", async () => {
		const guard = loadGuard();
		const main = { ...ctxOf("main"), sessionManager: { getSessionId: () => "S1" } };
		await guard.emit("tool_result", spawned("Alpha"), main);
		finishedFile("Alpha");
		expect((await guard.emit("tool_call", bash("sleep 5 && cat x", "p1"), main))?.block).toBe(true);
	});
});
