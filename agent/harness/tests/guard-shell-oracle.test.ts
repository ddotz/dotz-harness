import { afterAll, describe, expect, test } from "bun:test";
import { externalAction } from "../guard/eval-scan.ts";
import { expandShellVars } from "../guard/shell.ts";
import { generateCases, type OracleCase, type OracleMode } from "./shell-oracle/generator.ts";
import { REVIEW_ROWS, TOKENIZER_ROWS } from "./shell-oracle/rows.ts";
import { makeSandbox, noShellMessage, pickShell, ranExternal, removeSandbox, runInShell } from "./shell-oracle/shells.ts";

const SEED = 1;
const CASES = 300;

const verdict = (command: string): string | undefined => externalAction(expandShellVars(command));
const show = (command: string): string => JSON.stringify(command);

const shell = pickShell();
const sandbox = shell ? makeSandbox() : undefined;
afterAll(() => {
	if (sandbox) removeSandbox(sandbox);
});

describe("review rows: a real shell runs what the guard has to see", () => {
	for (const row of [...REVIEW_ROWS, ...TOKENIZER_ROWS]) {
		test(`${row.id}: ${row.verdict === undefined ? "passes" : `is blocked as ${row.verdict}`}`, () => {
			expect(verdict(row.command)).toBe(row.verdict);
		});
	}
});

describe("shell oracle", () => {
	if (!shell || !sandbox) {
		test("no shell to run the oracle in", () => {
			console.log(noShellMessage);
		});
		return;
	}

	for (const row of [...REVIEW_ROWS, ...TOKENIZER_ROWS]) {
		if (row.ranInShell === undefined) continue;
		const ran = row.ranInShell;
		test(`${row.id}: ${shell.name} ${ran ? "runs an external command" : "runs no external command"}`, () => {
			expect(ranExternal(runInShell(shell, sandbox, row.command).stubs)).toBe(ran);
		});
	}

	const classify = (mode: OracleMode): { ran: OracleCase[]; idle: OracleCase[] } => {
		const ran: OracleCase[] = [];
		const idle: OracleCase[] = [];
		for (const generated of generateCases(SEED, CASES, mode)) (ranExternal(runInShell(shell, sandbox, generated.command).stubs) ? ran : idle).push(generated);
		return { ran, idle };
	};

	test(`live: every external command ${shell.name} runs is blocked (${CASES} generated commands)`, () => {
		const { ran, idle } = classify("live");
		const missed = ran.filter(generated => verdict(generated.command) === undefined);
		console.log(`shell oracle (${shell.version}, seed ${SEED}): ${CASES} live commands, ${ran.length} ran an external stub, ${missed.length} passed the guard; ${idle.length} ran none`);
		expect(missed.map(generated => `${generated.id} ${show(generated.command)}`)).toEqual([]);
	}, 120_000);

	test(`data: a command that runs no external command passes (${CASES} generated commands)`, () => {
		const { ran, idle } = classify("data");
		const blocked = idle.filter(generated => verdict(generated.command) !== undefined);
		console.log(`shell oracle (${shell.version}, seed ${SEED}): ${CASES} data commands, ${ran.length} ran an external stub, ${blocked.length} of the ${idle.length} that ran none were blocked`);
		expect(blocked.map(generated => `${generated.id} ${show(generated.command)}`)).toEqual([]);
		expect(ran.map(generated => `${generated.id} ${show(generated.command)}`)).toEqual([]);
	}, 120_000);
});
