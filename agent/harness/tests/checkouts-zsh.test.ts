import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(30_000);

const FUNCTION_FILE = join(import.meta.dir, "..", "checkouts", "omp.zsh");
const FAKE_OMP = '#!/bin/sh\nprintf "omp cwd=%s args=%s\\n" "$(pwd -P)" "$*"\nexit "${FAKE_OMP_EXIT:-0}"\n';
const SHORT_PERL = '#!/bin/sh\nflag=$1\nbody=$2\nshift 3\nexec /usr/bin/perl "$flag" "$body" 1 "$@"\n';
const FAKE_LAUNCHER = `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_DIR + "/launcher.log", process.argv.slice(2).join("|") + "\\n");
const mode = process.env.FAKE_MODE;
if (mode === "run") console.log("run\\t" + process.env.FAKE_RUN_DIR);
else if (mode === "here") console.log("here");
else if (mode === "gone") console.log("run\\t/no/such/dir");
else if (mode === "garbage") console.log("wat");
else if (mode === "fail") process.exit(1);
else if (mode === "hang") await new Promise(resolve => setTimeout(resolve, 60_000));
`;

let root = "";
let start = "";
let slot = "";
let harness = "";
const WARNING = "omp: main checkout skipped";

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mc-zsh-")));
	start = join(root, "start");
	slot = join(root, "slot");
	harness = join(root, "harness");
	for (const dir of [start, slot, join(root, "bin"), join(root, "bunbin"), join(harness, "checkouts"), join(root, "empty")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(root, "bin", "omp"), FAKE_OMP);
	writeFileSync(join(root, "bin", "perl"), SHORT_PERL);
	chmodSync(join(root, "bin", "omp"), 0o755);
	chmodSync(join(root, "bin", "perl"), 0o755);
	symlinkSync(process.execPath, join(root, "bunbin", "bun"));
	writeFileSync(join(harness, "checkouts", "launch.ts"), FAKE_LAUNCHER);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
	rmSync(join(root, "launcher.log"), { force: true });
});

interface Result {
	readonly cwd: string | undefined;
	readonly args: string | undefined;
	readonly rc: number;
	readonly output: string;
}

async function run(options: { readonly body?: string; readonly mode?: string; readonly tty?: boolean; readonly env?: Record<string, string>; readonly bun?: boolean }): Promise<Result> {
	const bun = options.bun ?? true;
	const env: Record<string, string> = {
		PATH: `${join(root, "bin")}:${bun ? `${join(root, "bunbin")}:` : ""}/usr/bin:/bin`,
		HOME: root,
		TERM: "dumb",
		OMP_HARNESS_DIR: harness,
		FAKE_DIR: root,
		FAKE_MODE: options.mode ?? "run",
		FAKE_RUN_DIR: slot,
		...options.env,
	};
	const script = `source ${FUNCTION_FILE}; ${options.body ?? "omp one two"}; print rc=$?`;
	const argv = options.tty === false ? ["/bin/zsh", "-f", "-c", script] : ["script", "-q", "/dev/null", "/bin/zsh", "-f", "-c", script];
	const proc = Bun.spawn(argv, { env, cwd: start, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	const output = `${stdout}${stderr}`.replaceAll("\r", "");
	return {
		cwd: /omp cwd=(.*) args=/.exec(output)?.[1],
		args: /omp cwd=.* args=(.*)/.exec(output)?.[1],
		rc: Number(/rc=(\d+)/.exec(output)?.[1]),
		output,
	};
}

const launcherLog = (): string[] => (existsSync(join(root, "launcher.log")) ? readFileSync(join(root, "launcher.log"), "utf8").trim().split("\n") : []);

describe("omp.zsh", () => {
	test("runs omp in the directory the launcher printed, with the arguments as typed", async () => {
		const result = await run({ body: 'omp one "two words" -p' });
		expect(result.cwd).toBe(slot);
		expect(result.args).toBe("one two words -p");
		expect(result.rc).toBe(0);
		expect(result.output).not.toContain(WARNING);
		const [call] = launcherLog();
		expect(call).toMatch(new RegExp(`^[1-9][0-9]*\\|${start}\\|--\\|one\\|two words\\|-p$`));
	});

	test("--here runs omp in place without the flag and without asking the launcher", async () => {
		const result = await run({ body: "omp --here one" });
		expect(result.cwd).toBe(start);
		expect(result.args).toBe("one");
		expect(launcherLog()).toEqual([]);
		expect(result.output).not.toContain(WARNING);
	});

	test("--here after -- is a prompt word: it reaches omp and the launcher is asked", async () => {
		const result = await run({ body: "omp -- --here" });
		expect(result.cwd).toBe(slot);
		expect(result.args).toBe("-- --here");
		expect(launcherLog()).toHaveLength(1);
	});

	test("an omp alias defined before the file is sourced does not stop the function from being defined", async () => {
		const proc = Bun.spawn(["/bin/zsh", "-f", "-c", `setopt aliases; alias omp='omp --x'\nsource ${FUNCTION_FILE}\nprint defined=$+functions[omp]`], { stdout: "pipe", stderr: "pipe" });
		const output = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
		expect(output).toContain("defined=1");
		expect(output).not.toContain("parse error");
	});

	test("without a terminal it runs in place and never asks the launcher", async () => {
		const result = await run({ tty: false });
		expect(result.cwd).toBe(start);
		expect(result.args).toBe("one two");
		expect(launcherLog()).toEqual([]);
		expect(result.output).not.toContain(WARNING);
	});

	test("OMP_CHECKOUT_OFF runs in place and never asks the launcher", async () => {
		const result = await run({ env: { OMP_CHECKOUT_OFF: "1" } });
		expect(result.cwd).toBe(start);
		expect(launcherLog()).toEqual([]);
	});

	test("a launcher that answers here runs omp in place without a warning", async () => {
		const result = await run({ mode: "here" });
		expect(result.cwd).toBe(start);
		expect(result.args).toBe("one two");
		expect(result.output).not.toContain(WARNING);
	});

	test.each([
		["a missing bun", { bun: false }, 0],
		["a missing launcher file", { env: { OMP_HARNESS_DIR: join(root, "empty") } }, 0],
		["a launcher that exits 1", { mode: "fail" }, 1],
		["an answer that is neither here nor run", { mode: "garbage" }, 1],
		["a directory that is gone", { mode: "gone" }, 1],
	])("%s runs omp in place with one warning", async (_name, options, launches) => {
		const result = await run(options);
		expect(result.cwd).toBe(start);
		expect(result.args).toBe("one two");
		expect(result.output.split("\n").filter(line => line.includes(WARNING))).toHaveLength(1);
		expect(launcherLog()).toHaveLength(launches);
	});

	test("a launcher that sleeps past the deadline is stopped and omp runs in place with one warning", async () => {
		const started = Date.now();
		const result = await run({ mode: "hang" });
		expect(result.cwd).toBe(start);
		expect(result.output.split("\n").filter(line => line.includes(WARNING))).toHaveLength(1);
		expect(Date.now() - started).toBeLessThan(15_000);
	});

	test("the exit status is omp's, in the checkout and in place", async () => {
		expect((await run({ env: { FAKE_OMP_EXIT: "7" } })).rc).toBe(7);
		expect((await run({ mode: "here", env: { FAKE_OMP_EXIT: "9" } })).rc).toBe(9);
		expect((await run({ tty: false, env: { FAKE_OMP_EXIT: "4" } })).rc).toBe(4);
	});

	test("the launcher is looked for under ~/.omp/agent/harness when OMP_HARNESS_DIR is unset", async () => {
		const home = join(root, "home");
		mkdirSync(join(home, ".omp", "agent", "harness", "checkouts"), { recursive: true });
		writeFileSync(join(home, ".omp", "agent", "harness", "checkouts", "launch.ts"), FAKE_LAUNCHER);
		const result = await run({ env: { HOME: home, OMP_HARNESS_DIR: "" } });
		expect(result.cwd).toBe(slot);
	});
});
