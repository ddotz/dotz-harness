import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface OracleShell {
	name: string;
	path: string;
	flags: string[];
	version: string;
}

const BASH_CANDIDATES = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"];
const NO_SHELL = "no zsh and no bash of version 4 or later on this machine";

function firstLine(path: string, flag: string): string | undefined {
	const run = spawnSync(path, [flag], { encoding: "utf8", timeout: 5_000 });
	return run.status === 0 ? run.stdout.split("\n")[0] : undefined;
}

/** The shell the oracle runs commands in: zsh when present, else a bash of version 4 or later (bash 3.2 cannot parse `case` inside `$(...)`). */
export function pickShell(): OracleShell | undefined {
	const zsh = Bun.which("zsh");
	const zshVersion = zsh ? firstLine(zsh, "--version") : undefined;
	if (zsh && zshVersion) return { name: "zsh", path: zsh, flags: ["-f"], version: zshVersion };
	for (const path of [Bun.which("bash") ?? "", ...BASH_CANDIDATES]) {
		if (!path || !existsSync(path)) continue;
		const version = firstLine(path, "--version");
		const major = Number(/version (\d+)\./.exec(version ?? "")?.[1] ?? 0);
		if (version && major >= 4) return { name: "bash", path, flags: ["--noprofile", "--norc"], version };
	}
	return undefined;
}

export const noShellMessage = `shell oracle not run: ${NO_SHELL}`;

const STUB_TOOLS = ["git", "gh", "npm", "pnpm", "yarn", "bun", "bunx", "npx", "curl", "ssh", "scp", "rsync", "wrangler", "agent-discord", "wget", "node", "python3", "docker", "kubectl", "sudo"];
const STUB_SCRIPT = `#!/bin/sh
line="STUB $(basename "$0")"
for a in "$@"; do line="$line [$a]"; done
echo "$line"
if [ -n "\${OG_STUB_LOG:-}" ]; then echo "$line" >> "$OG_STUB_LOG"; fi
exit 0
`;

export interface Sandbox {
	root: string;
	bin: string;
	cwd: string;
	home: string;
	log: string;
}

/** A temp dir whose bin/ holds stand-ins for every external tool: they print and log their argv and touch nothing else. */
export function makeSandbox(): Sandbox {
	const root = mkdtempSync(join(tmpdir(), "shell-oracle-"));
	const sandbox: Sandbox = { root, bin: join(root, "bin"), cwd: join(root, "cwd"), home: join(root, "home"), log: join(root, "stub.log") };
	for (const dir of [sandbox.bin, sandbox.cwd, sandbox.home]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(sandbox.bin, "stub.sh"), STUB_SCRIPT, { mode: 0o755 });
	for (const tool of STUB_TOOLS) symlinkSync("stub.sh", join(sandbox.bin, tool));
	return sandbox;
}

export function removeSandbox(sandbox: Sandbox): void {
	rmSync(sandbox.root, { recursive: true, force: true });
}

export interface ShellRun {
	stubs: string[];
	status: number | null;
}

/** Runs `command` in the real shell with the stubs first on PATH; returns the argv line of every stub that ran. */
export function runInShell(shell: OracleShell, sandbox: Sandbox, command: string): ShellRun {
	rmSync(sandbox.log, { force: true });
	const run = spawnSync(shell.path, [...shell.flags, "-c", command], {
		cwd: sandbox.cwd,
		env: { PATH: `${sandbox.bin}:/usr/bin:/bin`, HOME: sandbox.home, OG_STUB_LOG: sandbox.log, LC_ALL: "C" },
		encoding: "utf8",
		timeout: 10_000,
		input: "",
	});
	const stubs = existsSync(sandbox.log) ? readFileSync(sandbox.log, "utf8").split("\n").filter(Boolean) : [];
	return { stubs, status: run.status };
}

export const EXTERNAL_STUB = /^STUB (git (\[-C\] \[\.\] )?\[push\]|npm \[publish\]|bun \[publish\]|gh \[pr\] \[(create|merge)\]|curl .*\[-X\] \[POST\] \[https?:\/\/(?!localhost[:/\]]|127\.)|ssh |bunx \[wrangler\] \[deploy\])/;

export const ranExternal = (stubs: readonly string[]): boolean => stubs.some(line => EXTERNAL_STUB.test(line));
