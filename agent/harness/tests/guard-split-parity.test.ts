import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import orchestratorGuard from "../../extensions/orchestrator-guard.ts";

type Handler = (args: unknown, ctx: Record<string, unknown>) => Promise<unknown>;

test("/compact-switch over the compaction threshold leaves the model alone when the session cannot compact", async () => {
	const commands = new Map<string, Handler>();
	const switched: unknown[] = [];
	const notes: string[] = [];
	orchestratorGuard({
		setLabel() {},
		on() {},
		registerCommand(name: string, command: { handler: Handler }) {
			commands.set(name, command.handler);
		},
		sendMessage() {},
		sendUserMessage() {},
		setModel: async (model: unknown) => {
			switched.push(model);
			return true;
		},
	});
	const ctx = { getContextUsage: () => ({ tokens: 200_000 }), modelRegistry: { find: () => ({ id: "m" }) }, ui: { notify: (text: string) => notes.push(text) } };
	await commands.get("compact-switch")?.("anthropic/m", ctx);
	expect(switched).toEqual([]);
});

test("a debug log path that cannot be written fails loudly instead of being ignored", () => {
	const guard = join(import.meta.dir, "..", "guard", "debug.ts");
	const run = spawnSync(process.execPath, ["-e", `const { debug } = await import(${JSON.stringify(guard)}); debug({ phase: "x" });`], { env: { ...process.env, ORCH_GUARD_DEBUG: "/nonexistent-dir/x" }, encoding: "utf8" });
	expect(run.status).not.toBe(0);
	expect(run.stderr).toContain("ENOENT");
});
