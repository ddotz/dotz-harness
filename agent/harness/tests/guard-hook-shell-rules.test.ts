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
	content?: { type: string; text: string }[];
}

const ACTIVE_ENV = "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n";
const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_WORKER_ENV", "DOTZ_LANE", "HOME"] as const;

let saved: Record<string, string | undefined> = {};
let sandbox = "";
let cwd = "";

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-shell-"));
	cwd = join(sandbox, "proj");
	mkdirSync(cwd);
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	process.env.ORCH_GUARD_WORKER_ENV = join(sandbox, "worker-env.sh");
	process.env.HOME = join(sandbox, "home");
	delete process.env.DOTZ_LANE;
	writeFileSync(join(sandbox, "worker-env.sh"), ACTIVE_ENV);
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
	const emit = async (name: string, event: Fields, ctx: Fields): Promise<Verdict | undefined> => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
		return result as Verdict | undefined;
	};
	return { emit };
}

const ctxOf = (kind: "main" | "sub", id = "S1"): Fields => ({ agent: { kind, id }, cwd, sessionManager: { getSessionId: () => id }, hasUI: false, ui: { notify() {} } });
const bash = (command: string, toolCallId: string): Fields => ({ toolName: "bash", input: { command }, toolCallId });
const bashResult = (command: string, text: string, exitCode: number, toolCallId: string): Fields => ({
	toolName: "bash",
	input: { command },
	toolCallId,
	content: [{ type: "text", text: exitCode === 0 ? text : `${text}\n\n\nCommand exited with code ${exitCode}` }],
	details: { exitCode },
	isError: exitCode !== 0,
});
const spawned = (id: string): Fields => ({
	toolName: "task",
	input: { tasks: [{ task: "Fix a.ts.\nAcceptance: bun test passes" }] },
	toolCallId: `spawn-${id}`,
	content: [{ type: "text", text: `Spawned agent \`${id}\` (job \`j-${id}\`)` }],
	isError: false,
});
const finished = (id: string): Fields => ({
	toolName: "wait",
	input: {},
	toolCallId: `wait-${id}`,
	content: [{ type: "text", text: `<task-result id="${id}" status="completed">\n<output>\ndone\n</output>\n</task-result>` }],
	isError: false,
});
const phases = (): string[] => {
	const file = join(process.env.ORCH_GUARD_LOG_DIR ?? "", "guard-blocks.jsonl");
	const rows: BlockRow[] = existsSync(file) ? parseRows(readFileSync(file, "utf8")) : [];
	return rows.map(row => row.phase);
};

describe("deletion rule", () => {
	for (const kind of ["main", "sub"] as const) {
		test(`rm -rf ~/.ssh is blocked for ${kind}, rm -rf build passes`, async () => {
			const guard = loadGuard();
			const ctx = ctxOf(kind);
			const refused = await guard.emit("tool_call", bash("rm -rf ~/.ssh", "d1"), ctx);
			expect(refused?.block).toBe(true);
			expect(refused?.reason).toContain("보호 경로");
			expect((await guard.emit("tool_call", bash("rm -rf $HOME/.ssh/keys", "d2"), ctx))?.block).toBe(true);
			expect((await guard.emit("tool_call", bash("rm -rf build", "d3"), ctx))?.block).toBeUndefined();
			expect(phases()).toEqual(["deletion-block", "deletion-block"]);
		});
	}

	test("a recursive rm of a glob is blocked, an exact path passes", async () => {
		const guard = loadGuard();
		const ctx = ctxOf("sub");
		const refused = await guard.emit("tool_call", bash("rm -rf /tmp/dz-*", "g1"), ctx);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("glob");
		expect((await guard.emit("tool_call", bash("rm -rf /tmp/dz-1234", "g2"), ctx))?.block).toBeUndefined();
	});
});

describe("polling rule", () => {
	test("sleep before a status read is blocked while a worker runs and passes with none", async () => {
		const guard = loadGuard();
		const main = ctxOf("main");
		expect((await guard.emit("tool_call", bash("sleep 30 && cat log", "p0"), main))?.block).toBeUndefined();
		await guard.emit("tool_result", spawned("w1"), main);
		const refused = await guard.emit("tool_call", bash("sleep 30 && cat log", "p1"), main);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("blocking wait");
		expect((await guard.emit("tool_call", bash("make test", "p2"), main))?.block).toBeUndefined();
		await guard.emit("tool_result", finished("w1"), main);
		expect((await guard.emit("tool_call", bash("sleep 30 && cat log", "p3"), main))?.block).toBeUndefined();
		expect(phases()).toEqual(["polling-block"]);
	});

	test("a worker session is never held to the polling rule", async () => {
		const guard = loadGuard();
		await guard.emit("tool_result", spawned("w1"), ctxOf("main"));
		expect((await guard.emit("tool_call", bash("sleep 1 && cat log", "p1"), ctxOf("sub", "W1")))?.block).toBeUndefined();
	});
});

describe("failure streak", () => {
	for (const kind of ["main", "sub"] as const) {
		test(`three identical failures, then the fourth same-head call is blocked once and then allowed (${kind})`, async () => {
			const guard = loadGuard();
			const ctx = ctxOf(kind);
			const fail = async (id: string, command: string) => {
				expect((await guard.emit("tool_call", bash(command, id), ctx))?.block).toBeUndefined();
				return await guard.emit("tool_result", bashResult(command, "make: *** [test] Error 2", 2, id), ctx);
			};
			expect(await fail("f1", "make test")).toBeUndefined();
			expect(await fail("f2", "make test")).toBeUndefined();
			const third = await fail("f3", "make test");
			expect(third?.content?.[0].text).toContain("make: *** [test] Error 2");
			expect(third?.content?.at(-1)?.text).toContain("근본 원인");

			const refused = await guard.emit("tool_call", bash("make test -j2", "f4"), ctx);
			expect(refused?.block).toBe(true);
			expect(refused?.reason).toContain("근본 원인");
			expect((await guard.emit("tool_call", bash("make test -j2", "f5"), ctx))?.block).toBeUndefined();
			expect((await guard.emit("tool_call", bash("make test", "f6"), ctx))?.block).toBeUndefined();
			expect(phases()).toEqual(["failure-streak-block"]);
		});
	}

	test("a success or a different failure resets the streak", async () => {
		const guard = loadGuard();
		const ctx = ctxOf("sub");
		const run = async (id: string, command: string, text: string, code: number) => {
			const verdict = await guard.emit("tool_call", bash(command, id), ctx);
			await guard.emit("tool_result", bashResult(command, text, code, id), ctx);
			return verdict;
		};
		await run("r1", "make test", "Error 2", 2);
		await run("r2", "make test", "Error 2", 2);
		await run("r3", "make test", "ok", 0);
		await run("r4", "make test", "Error 2", 2);
		await run("r5", "make test", "Error 2", 2);
		expect((await run("r6", "make test", "Error 2", 2))?.block).toBeUndefined();
		expect((await run("r7", "make test", "other failure", 2))?.block).toBe(true);
		expect((await run("r8", "make test", "other failure", 2))?.block).toBeUndefined();
		expect((await run("r9", "make test", "Error 2", 2))?.block).toBeUndefined();
		expect((await run("r10", "make test", "Error 2", 2))?.block).toBeUndefined();
		expect(phases()).toEqual(["failure-streak-block"]);
	});

	test("two sessions keep separate histories", async () => {
		const guard = loadGuard();
		for (const id of ["a1", "a2", "a3"]) await guard.emit("tool_result", bashResult("make test", "Error 2", 2, id), ctxOf("sub", "A"));
		expect((await guard.emit("tool_call", bash("make test", "b1"), ctxOf("sub", "B")))?.block).toBeUndefined();
		expect((await guard.emit("tool_call", bash("make test", "a4"), ctxOf("sub", "A")))?.block).toBe(true);
	});
});

describe("gh api graphql in a worker", () => {
	const blocked = [
		`gh api graphql -f query='mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }'`,
		`gh api graphql -f query='query { a } mutation { b }'`,
		`gh api graphql -f query='{ viewer { login } }'`,
		`gh api graphql -F query=@q.graphql`,
		`gh api graphql -f owner=x`,
		`gh api graphql -X DELETE -f query='query { a }'`,
		`gh api graphql --input body.json -f query='query { a }'`,
		`gh api -iq graphql repos/o/r/issues -f query=query -f title=pwned`,
		`gh api graphql -f query='query { a }' -if 'query=mutation { b }'`,
		`gh api repos/o/r/issues -iXPOST`,
		`gh api graphql -f query="query { a } $MUT M { b }" -f operationName=M`,
		`gh api graphql -f query="query { a } $(printf mut)ation M { b }" -f operationName=M`,
		`gh api graphql -f query=query{a}mut{a,a}tion{b}`,
		`flock /tmp/l -c "gh api graphql -f 'query=query {x} mutation M {y}' -f operationName=M"`,
		`gh api graphql repos/o/r/issues -f query='query { a }' -f title=x`,
		`gh api graphql -f query=query* -f operationName=M`,
	];
	const allowed = [
		`gh api graphql -f query='query { viewer { login } }'`,
		`gh api graphql -F owner=x --raw-field query='  query($owner: String!) { user(login: $owner) { id } }'`,
		`gh api graphql -F o=x -f query="query(\\$o: String!) { user(login: \\$o) { id } }"`,
		`gh api /graphql -fquery='query { viewer { login } }' --jq .data`,
		`gh api graphql --field=query='query { a }' -X POST`,
		`gh api graphql -f query='query { repository(owner: "o", name: "r") { mutationCount } }'`,
		`gh api graphql -f query='query { a { _mutation_ } }'`,
	];
	for (const command of blocked)
		test(`blocked: ${command}`, async () => {
			const refused = await loadGuard().emit("tool_call", bash(command, "q1"), ctxOf("sub", "W1"));
			expect(refused?.block).toBe(true);
			expect(refused?.reason).toContain("gh api write");
			expect(phases()).toEqual(["sub-external-block"]);
		});
	for (const command of allowed)
		test(`passes: ${command}`, async () => {
			expect((await loadGuard().emit("tool_call", bash(command, "q2"), ctxOf("sub", "W1")))?.block).toBeUndefined();
			expect(phases()).toEqual([]);
		});
});

test("an eval cell that builds a mutation into a graphql query is blocked", async () => {
	const code = 'Bun.spawn(["gh", "api", "graphql", "-f", `query=query { a } ${"mutation"} M { b }`, "-f", "operationName=M"])';
	const refused = await loadGuard().emit("tool_call", { toolName: "eval", input: { language: "js", code }, toolCallId: "e1" }, ctxOf("sub", "W1"));
	expect(refused?.block).toBe(true);
	expect(phases()).toEqual(["sub-eval-block"]);
});

describe("worker boundary: layer 2 agrees with worker-env.sh and the shims", () => {
	const passes = [
		"git push /tmp/local-bare.git",
		"git push -u ./bare.git HEAD:refs/heads/x",
		"git push --force-with-lease=main ../bare.git main",
		"git push -o ci.skip /tmp/local-bare.git main",
		"git -C work push file:///tmp/local-bare.git main",
		"git push . HEAD:refs/heads/copy",
		"which -a gh npm ssh zsh",
		"whereis ssh",
	];
	const blocked: [string, string][] = [
		["git push origin main", "git push"],
		["git push https://example.invalid/r.git main", "git push"],
		["git push", "git push"],
		["git push origin /tmp/local-bare.git", "git push"],
		["git push --repo=https://example.invalid/r.git", "git push"],
		["git push --receive-pack=/tmp/x /tmp/local-bare.git", "git push"],
		["git push $REMOTE main", "git push"],
		["git push -o /tmp/local-bare.git origin", "git push"],
		["git lfs push /tmp/local-bare.git", "git push"],
		["which ssh && ssh devbox uptime", "remote host"],
	];
	for (const command of passes)
		test(`passes: ${command}`, async () => {
			expect((await loadGuard().emit("tool_call", bash(command, "w1"), ctxOf("sub", "W1")))?.block).toBeUndefined();
			expect(phases()).toEqual([]);
		});
	for (const [command, kind] of blocked)
		test(`blocked: ${command}`, async () => {
			const refused = await loadGuard().emit("tool_call", bash(command, "w2"), ctxOf("sub", "W1"));
			expect(refused?.block).toBe(true);
			expect(refused?.reason).toContain(`(${kind})`);
		});
});
