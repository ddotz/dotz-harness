import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HARNESS = join(import.meta.dir, "..");
const OVERRIDES = /^(DONE_GATE_|ORCH_GUARD_|HARNESS_|PI_CODING_AGENT_DIR$)/;

let sandbox = "";

beforeAll(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "agent-home-")));
});

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const SCRIPT = `
	const { stateDir, setupCommit, writePassed } = await import(${JSON.stringify(join(HARNESS, "gate", "log.ts"))});
	const state = await import(${JSON.stringify(join(HARNESS, "guard", "state.ts"))});
	const { workerEnvFile } = await import(${JSON.stringify(join(HARNESS, "guard", "worker-env.ts"))});
	const { restartDir, saveRequest } = await import(${JSON.stringify(join(HARNESS, "restart", "restart.ts"))});
	const { peersDir, register } = await import(${JSON.stringify(join(HARNESS, "peers", "bus.ts"))});
	const { effortSetupOfAgent } = await import(${JSON.stringify(join(HARNESS, "guard", "budget.ts"))});
	writePassed("/tmp/repo", {});
	state.saveState({ cwd: "/tmp/repo", workers: {} });
	saveRequest(restartDir(), { sessionId: "s1", cause: "asked", reason: "x", at: Date.now() });
	register(peersDir(), { id: "p1", name: "p", cwd: "/tmp", pid: process.pid, startedAt: "now" });
	console.log(JSON.stringify({ gateState: stateDir(), guardState: state.stateDir(), workerEnv: workerEnvFile(), restart: restartDir(), peers: peersDir(), setup: setupCommit(), taskEffort: effortSetupOfAgent("task").roleSelector?.split(":").pop() }));
`;

function run(home: string, agentHome?: string): Record<string, string | undefined> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !OVERRIDES.test(key)) env[key] = value;
	env.HOME = home;
	if (agentHome) env.HARNESS_AGENT_HOME = agentHome;
	const result = Bun.spawnSync([process.execPath, "-e", SCRIPT], { cwd: sandbox, env });
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
	return JSON.parse(result.stdout.toString());
}

test("a host that ships its own copy keeps every harness-owned path in HARNESS_AGENT_HOME, writes none of them under HOME, and still reads omp's own settings", () => {
	const home = join(sandbox, "home-a");
	const shipped = join(sandbox, "dotz", "harness", "coding");
	mkdirSync(join(home, ".omp", "agent"), { recursive: true });
	writeFileSync(join(home, ".omp", "agent", "config.yml"), "modelRoles:\n  task: anthropic/claude-sonnet-5-5:high\n");
	mkdirSync(join(shipped, "harness"), { recursive: true });
	writeFileSync(join(shipped, "harness", ".setup-version"), "abcdef1234567\n");
	const paths = run(home, shipped);
	expect(paths).toEqual({
		gateState: join(shipped, "gate-state"),
		guardState: join(shipped, "orchestrator-state"),
		workerEnv: join(shipped, "harness", "worker-env.sh"),
		restart: join(shipped, "harness", "state", "restart"),
		peers: join(shipped, "harness", "state", "peers"),
		setup: "abcdef1234567",
		taskEffort: "high",
	});
	expect(readdirSync(join(home, ".omp", "agent"))).toEqual(["config.yml"]);
});

test("without HARNESS_AGENT_HOME the harness keeps omp's default agent dir, wherever its code is loaded from", () => {
	const home = join(sandbox, "home-b");
	mkdirSync(home);
	const paths = run(home);
	expect(paths.gateState).toBe(join(home, ".omp", "agent", "gate-state"));
	expect(paths.guardState).toBe(join(home, ".omp", "agent", "orchestrator-state"));
	expect(paths.restart).toBe(join(home, ".omp", "agent", "harness", "state", "restart"));
});
