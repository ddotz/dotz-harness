import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listMistakes } from "../gate/mistakes.ts";
import { alive, commitGate, dies, edit, fixture, git, outcomes, pidFile, pidOf, put, rows, session, sessionFileOf, shimGit, sibling, useGateFixtures } from "./done-gate-fixture";
import type { Session } from "./done-gate-fixture";

useGateFixtures();

const hanging = (file: string) => ({ checks: [{ name: "hang", command: `echo $$ > "${file}"; sleep 30`, paths: ["src/**"], timeoutSec: 60 }] });
const REASON = "no type or test can know which file the user meant to have changed";
const WRONG = "the user says the wrong file was changed";

describe("done gate errors: what could not be judged is logged, not dropped", () => {
	test("(item 7) a base that is gone in a repo changed only through bash is an error row with the notice, and the stop is allowed", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.bash("printf '// TODO: remove this hack later\\nexport const a = 1;\\n' > src/a.ts && git commit -q --amend -am amended");
		git(fx.root, "reflog", "expire", "--expire=now", "--all");
		git(fx.root, "gc", "-q", "--prune=now");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain(fx.root);
		expect(s.notices.some(notice => notice.includes("not enforced") && notice.includes(fx.root))).toBe(true);
	}, 30_000);

	test("(item 7) a base that came late in a repo reached through cd is an error row with the notice, and the stop is allowed", async () => {
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "300";
		const fx = fixture(undefined);
		const slow = sibling(fx, "slowrepo", undefined);
		shimGit(fx, '[[ "$*" == *slowrepo* && "$*" == *status* ]] && sleep 2');
		const s = session(fx);
		await s.prompt();
		await s.bash(`cd ${slow} && printf '// TODO: remove this hack later\\n' > src/a.ts`);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].outcome).toEqual({ [slow]: "error" });
		expect(rows(fx)[0].error).toContain("was late");
		expect(s.notices.some(notice => notice.includes("not enforced"))).toBe(true);
	}, 30_000);
});

describe("done gate errors: a session that leaves frees only its own state", () => {
	const leavers: Record<string, (b: Session) => Promise<void>> = {
		"a /new or switch": b => b.alongside("B2").switchSession(sessionFileOf("B")),
		"a branch": b => b.alongside("B2").branch(sessionFileOf("B")),
		"a shutdown": b => b.shutdown(),
	};
	for (const [name, leave] of Object.entries(leavers)) {
		test(`(item 7) ${name} of session B cancels B's running check and leaves session A's run in place`, async () => {
			process.env.DONE_GATE_STOP_BUDGET_MS = "100";
			const fx = fixture({ checks: [] });
			const fileA = pidFile(fx, "check-a");
			const fileB = pidFile(fx, "check-b");
			commitGate(fx, hanging(fileA));
			const other = sibling(fx, "other", hanging(fileB));
			const a = session(fx, { id: "A" });
			const b = a.alongside("B", { cwd: other });
			await a.prompt();
			await b.prompt();
			edit(fx, "src/a.ts", "export const a = 2;\n");
			put(other, { "src/a.ts": "export const a = 2;\n" });
			expect((await a.stop())?.reason).toContain("still running");
			expect((await b.stop())?.reason).toContain("still running");
			await leave(b);
			expect(await dies(pidOf(fileB))).toBe(true);
			expect(alive(pidOf(fileA))).toBe(true);
			expect((await a.stop())?.reason).toContain("still running");
			await a.shutdown();
		}, 30_000);
	}
});

describe("done gate errors: mistakes follow the user's decisions", () => {
	beforeEach(() => {
		process.env.DONE_GATE_MISTAKES = "1";
	});
	afterEach(() => {
		delete process.env.DONE_GATE_MISTAKES;
	});

	test("mistake blocking is off by default when DONE_GATE_MISTAKES is unset", async () => {
		delete process.env.DONE_GATE_MISTAKES;
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("(item 9) a /gate-ok that is spent accepts the proposals to close a user's mistake without a check; a mistake still open stays open", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		await s.tool("mistake", { action: "open", text: "the user says the test was skipped", source: "user", repeat: true });
		const proposal = await s.tool("mistake", { action: "resolve", id: "m1", cause: "unclear request", check: { kind: "none", reason: REASON } });
		expect(proposal.content[0].text).toContain("NOT closed");
		expect((await s.stop())?.decision).toBe("block");
		await s.command("gate-ok", "accepted the proposal for m1");
		expect(await s.stop()).toBeUndefined();
		expect(listMistakes("s1").map(mistake => [mistake.id, mistake.status])).toEqual([
			["m1", "unencoded"],
			["m2", "open"],
		]);
		await s.prompt();
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain("Unresolved mistake m2");
		expect(again?.reason).not.toContain("Unresolved mistake m1");
		expect(s.notices.some(notice => notice.includes("m1") && notice.includes("unencoded"))).toBe(true);
	}, 30_000);

	test("(item 9) a stop that is refused spends no /gate-ok and accepts no proposal", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		await s.tool("mistake", { action: "resolve", id: "m1", cause: "unclear request", check: { kind: "none", reason: REASON } });
		expect((await s.stop())?.decision).toBe("block");
		expect(listMistakes("s1")[0].status).toBe("proposed-unencoded");
	}, 30_000);

	test("(item 9) a branch carries the parent's obligations into the new session when the event names the parent's session file", async () => {
		const fx = fixture(undefined);
		const parent = session(fx, { id: "parent" });
		await parent.prompt();
		await parent.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		const child = session(fx, { id: "child" });
		await child.prompt();
		expect(await child.stop()).toBeUndefined();
		await child.branch(sessionFileOf("parent"));
		await child.prompt();
		const refused = await child.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("Unresolved mistake m1");
		expect(listMistakes("parent")).toHaveLength(1);
	}, 30_000);

	test("(item 9) a branch whose event names no parent file inherits nothing", async () => {
		const fx = fixture(undefined);
		const parent = session(fx, { id: "parent" });
		await parent.prompt();
		await parent.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		const child = session(fx, { id: "child" });
		await child.prompt();
		await child.branch(undefined);
		await child.prompt();
		expect(await child.stop()).toBeUndefined();
	}, 30_000);

	test("(item 9) a fork switch inherits like a branch; a /new or resume switch does not", async () => {
		const fx = fixture(undefined);
		const parent = session(fx, { id: "parent" });
		await parent.prompt();
		await parent.tool("mistake", { action: "open", text: WRONG, source: "user", repeat: true });
		const forked = session(fx, { id: "forked" });
		await forked.switchSession(sessionFileOf("parent"), "fork");
		await forked.prompt();
		expect((await forked.stop())?.decision).toBe("block");
		for (const reason of ["new", "resume"]) {
			const fresh = session(fx, { id: `fresh-${reason}` });
			await fresh.switchSession(sessionFileOf("parent"), reason);
			await fresh.prompt();
			expect(await fresh.stop()).toBeUndefined();
		}
	}, 30_000);
});
