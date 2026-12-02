import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync as symlink, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";

const ENV_FILE = join(import.meta.dir, "..", "worker-env.sh");
const WORKER_BIN = join(import.meta.dir, "..", "worker-bin");
const STUB = `#!/bin/sh
[ -z "\${STUB_LOG:-}" ] || printf '%s\\n' "\${0##*/}" >>"$STUB_LOG"
printf 'stub:%s\\0' "\${0##*/}"
for a in "$@"; do printf '%s\\0' "$a"; done
[ -z "\${STUB_CAT:-}" ] || cat
exit "\${STUB_EXIT:-0}"
`;
const STUBBED = ["gh", "npm", "pnpm", "yarn", "bun", "ssh", "scp", "sftp", "wget"];
const BLOCKED_MESSAGE = /^blocked by orchestrator-guard: .+; list it under External actions needed$/m;

let sandbox = "";
let stubs = "";
let work = "";

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "og-worker-bin-"));
	stubs = join(sandbox, "stubs");
	work = join(sandbox, "work");
	mkdirSync(stubs);
	mkdirSync(work);
	mkdirSync(join(sandbox, "home"));
	mkdirSync(join(sandbox, "tmp"));
	for (const name of STUBBED) putStub(name);
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

function putStub(name: string): void {
	writeFileSync(join(stubs, name), STUB);
	chmodSync(join(stubs, name), 0o755);
}

function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function workerEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	for (const key of Object.keys(env)) if (key.startsWith("ORCH_GUARD_")) delete env[key];
	for (const key of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "STUB_EXIT", "STUB_CAT", "STUB_LOG", "STUB_ENV_OUT", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME", "NPM_TOKEN", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "npm_config_userconfig", "SSH_AUTH_SOCK"]) delete env[key];
	return { ...env, HOME: join(sandbox, "home"), TMPDIR: join(sandbox, "tmp"), PATH: `${stubs}:${process.env.PATH}`, ...extra };
}

function sourced(script: string, args: string[] = [], extra: Record<string, string> = {}) {
	const run = spawnSync("bash", ["-c", `. "${ENV_FILE}"; ${script}`, "bash", ...args], { cwd: work, env: workerEnv(extra), encoding: "utf8" });
	return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

const reached = (name: string, args: string[]) => `stub:${name}\0${args.map(arg => `${arg}\0`).join("")}`;

describe("gh", () => {
	const reads: string[][] = [
		["pr", "view", "12"],
		["issue", "view", "1"],
		["repo", "view"],
		["run", "view", "5", "--log"],
		["release", "view", "v1"],
		["search", "issues", "label:bug"],
		["auth", "status"],
		["api", "repos/a/b"],
		["api", "/repos/a/b/pulls", "-H", "Accept: application/json", "-q", ".[]"],
		["api", "-X", "GET", "repos/a/b"],
		["api", "--method=get", "repos/a/b"],
		["api", "-XGET", "repos/a/b"],
		["api", "graphql", "-f", "query=query { viewer { login } }"],
		["api", "graphql", "-F", "owner=x", "--raw-field", "query=  query($owner: String!) { user(login: $owner) { id } }"],
		["api", "graphql", "-f", "query=query { repository(owner: \"o\", name: \"r\") { mutationCount } }"],
		["api", "graphql", "-f", "query=query { a { mutations { id } } }"],
		["-R", "owner/repo", "pr", "view", "12"],
		["--repo=owner/repo", "issue", "view", "1"],
		["-Rowner/repo", "run", "list"],
		["-R", "owner/repo", "--repo", "other/repo", "pr", "diff", "3"],
		["-R", "owner/repo", "api", "repos/a/b"],
	];
	const writes: string[][] = [
		[],
		["pr", "create", "--fill"],
		["repo", "delete", "a/b"],
		["auth", "login"],
		["api", "-X", "POST", "repos/a/b/issues"],
		["api", "-XDELETE", "repos/a/b"],
		["api", "--method", "PATCH", "repos/a/b"],
		["api", "repos/a/b", "-f", "a=b"],
		["api", "repos/a/b", "--field", "a=b"],
		["api", "repos/a/b", "--raw-field=a=b"],
		["api", "repos/a/b", "-fa=b"],
		["api", "repos/a/b", "-if", "a=b"],
		["api", "repos/a/b", "--input", "body.json"],
		["api", "graphql", "-f", "query=mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }"],
		["api", "graphql", "-f", "owner=x"],
		["api", "graphql", "-X", "DELETE", "-f", "query=query { a }"],
		["api", "graphql", "-f", "query=query { a { mutation { b } } }"],
		["-R", "owner/repo", "pr", "create", "--fill"],
		["-R", "owner/repo", "api", "-X", "POST", "repos/a/b/issues"],
		["-R"],
	];

	test.each(reads)("a read reaches the real gh with its argv: %p", (...args) => {
		const run = sourced('gh "$@"', args);
		expect(run.stdout).toBe(reached("gh", args));
		expect(run.status).toBe(0);
	});

	test.each(writes)("a write fails before the stub and names what was blocked: %p", (...args) => {
		const run = sourced('gh "$@"', args);
		expect(run.status).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toMatch(BLOCKED_MESSAGE);
	});
});

describe("package publish", () => {
	const publishing: Record<string, string[][]> = {
		npm: [["publish"], ["--prefix", "pkg", "publish"], ["-w", "a", "publish"], ["--workspace=a", "publish"], ["--", "publish"]],
		pnpm: [["publish"], ["--filter", "a", "publish"]],
		yarn: [["publish"], ["npm", "publish"]],
		bun: [["publish"]],
	};
	const passing = [["install"], ["run", "build", "--", "publish"]];

	for (const [tool, forms] of Object.entries(publishing)) {
		test.each(forms)(`${tool} fails before the stub: %p`, (...args) => {
			const run = sourced(`${tool} "$@"`, args);
			expect(run.status).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
		});

		test.each(passing)(`${tool} passes the other subcommands through unchanged: %p`, (...args) => {
			const run = sourced(`${tool} "$@"`, args);
			expect(run.stdout).toBe(reached(tool, args));
			expect(run.status).toBe(0);
		});
	}

	test("a package manager shim keeps stdin and the exit code of the real binary", () => {
		const run = sourced("printf 'piped' | npm install", [], { STUB_CAT: "1", STUB_EXIT: "3" });
		expect(run.stdout).toBe(`${reached("npm", ["install"])}piped`);
		expect(run.status).toBe(3);
	});

	describe.each(["bash", "zsh"] as const)("%s", shell => {
		const reaches = (tool: string, args: string[]) => {
			const run = spawnSync(shell, ["-fc", `. "${ENV_FILE}"; ${tool} "$@"`, "t", ...args], { cwd: work, env: workerEnv(), encoding: "utf8" });
			return { status: run.status, stdout: run.stdout, stderr: run.stderr };
		};

		test.each<[string, string[]]>([
			["pnpm", ["-w", "publish"]],
			["bun", ["-c", "publish"]],
			["npm", ["--dir", "x", "publish"]],
			["npm", ["--prefix", "--", "publish"]],
			["npm", ["run", "publish"]],
			["yarn", ["view", "publish"]],
			["npm", ["--prefix", "pkg", "--", "publish"]],
		])("%s %p fails before the stub: publish is refused as any word before --", (tool, args) => {
			const run = reaches(tool, args);
			expect(run.status).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
		});

		test("after -- the word publish is an argument of the script, as in npm run build -- publish", () => {
			const run = reaches("npm", ["run", "build", "--", "publish"]);
			expect(run.stdout).toBe(reached("npm", ["run", "build", "--", "publish"]));
		});

		const WRITES: Record<string, string[][]> = {
			npm: [["unpublish", "a@1"], ["deprecate", "a", "msg"], ["dist-tag", "add", "a@1", "x"], ["owner", "add", "u", "a"], ["access", "set", "status=public"], ["token", "create"], ["team", "create", "o:t"], ["org", "set", "o", "u"], ["adduser"], ["login"], ["logout"], ["star", "a"], ["unstar", "a"], ["hook", "add", "a", "u", "s"], ["--registry", "r", "unpublish", "a"]],
			pnpm: [["unpublish", "a@1"], ["token", "create"], ["-w", "unpublish", "a"]],
			yarn: [["npm", "tag", "add", "a@1", "x"], ["npm", "login"], ["npm", "publish"], ["unpublish", "a@1"], ["--cwd", "x", "npm", "tag", "rm", "a", "x"]],
		};

		for (const [tool, forms] of Object.entries(WRITES)) {
			test.each(forms)(`${tool} registry write fails before the stub: %p`, (...args) => {
				const run = reaches(tool, args);
				expect(run.status).toBe(1);
				expect(run.stdout).toBe("");
				expect(run.stderr).toMatch(BLOCKED_MESSAGE);
			});
		}

		test.each<[string, string[]]>([
			["npm", ["install", "tag"]],
			["yarn", ["tag"]],
			["bun", ["login"]],
			["pnpm", ["install", "--filter", "a"]],
			["pnpm", ["add", "login"]],
		])("%s %p still reaches the real binary", (tool, args) => {
			const run = reaches(tool, args);
			expect(run.stdout).toBe(reached(tool, args));
		});
	});

	test("for random argv without a publish word every package manager shim passes argv through byte-identical", () => {
		const registryWords = ["publish", "unpublish", "deprecate", "dist-tag", "dist-tags", "owner", "author", "access", "token", "team", "org", "adduser", "login", "logout", "star", "unstar", "hook", "tag"];
		const arg = fc.string({ unit: "binary" }).filter(text => !text.includes("\0") && !registryWords.includes(text));
		fc.assert(
			fc.property(fc.constantFrom("npm", "pnpm", "yarn", "bun"), fc.array(arg, { maxLength: 6 }), (tool, args) => {
				const run = sourced(`${tool} "$@"`, args);
				expect(run.stdout).toBe(reached(tool, args));
				expect(run.status).toBe(0);
			}),
			{ numRuns: 40 },
		);
	});
});

describe("wget", () => {
	const reads: string[][] = [
		["https://example.invalid/a.txt"],
		["--method=GET", "https://example.invalid/a.txt"],
		["--method", "head", "https://example.invalid/a.txt"],
		["--header", "X-Post: --post-data", "https://example.invalid/a.txt"],
		["--", "https://example.invalid/--post-data"],
	];
	const writes: string[][] = [
		["--post-data=a=b", "https://example.invalid/x"],
		["--post-file=body.json", "https://example.invalid/x"],
		["--method=POST", "https://example.invalid/x"],
		["--method", "PUT", "https://example.invalid/x"],
		["--body-data=a=b", "https://example.invalid/x"],
		["--body-file=body.json", "https://example.invalid/x"],
		["--post-d=a=b", "https://example.invalid/x"],
		["--method"],
	];

	test.each(reads)("a download reaches the real wget with its argv: %p", (...args) => {
		const run = sourced('wget "$@"', args);
		expect(run.stdout).toBe(reached("wget", args));
		expect(run.status).toBe(0);
	});

	test.each(writes)("an upload fails before the stub and names what was blocked: %p", (...args) => {
		const run = sourced('wget "$@"', args);
		expect(run.status).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toMatch(BLOCKED_MESSAGE);
	});
});

describe("ssh, scp and sftp", () => {
	test.each(["ssh", "scp", "sftp"])("%s fails before the stub", name => {
		const run = sourced(`${name} host true`);
		expect(run.status).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toMatch(BLOCKED_MESSAGE);
	});

	test("GIT_SSH_COMMAND names the wrapper that restores the agent, not the shim and not the real ssh", () => {
		const run = sourced('printf %s "$GIT_SSH_COMMAND"');
		expect(run.stdout).toBe(`'${join(WORKER_BIN, "..", "worker-git-ssh.sh")}'`);
	});

	test.each<Record<string, string>>([{ GIT_SSH_COMMAND: "my-ssh -v" }, { GIT_SSH: "/usr/local/bin/my-ssh" }])("an existing %p is left alone", extra => {
		const run = sourced('printf %s "${GIT_SSH_COMMAND:-}"', [], extra);
		expect(run.stdout).toBe(extra.GIT_SSH_COMMAND ?? "");
	});

	test("git over an ssh remote still reaches the real ssh", () => {
		const log = join(sandbox, "stub.log");
		sourced("git ls-remote git@example.invalid:r.git", [], { STUB_LOG: log });
		expect(readFileSync(log, "utf8")).toMatch(/^(ssh\n)+$/);
	});
});

describe("PATH", () => {
	test("worker-bin comes first, once, however often the env file is sourced", () => {
		const run = sourced(`. "${ENV_FILE}"; bash -c '. "${ENV_FILE}"; printf %s "$PATH"'`);
		expect(run.stdout.split(":")[0]).toBe(WORKER_BIN);
		expect(run.stdout.split(":").filter(entry => entry === WORKER_BIN)).toHaveLength(1);
	});

	test("the shims resolve the real binary after worker-bin, whatever else is on PATH", () => {
		const run = sourced("command -v gh npm ssh");
		expect(run.stdout.split("\n").filter(Boolean)).toEqual(["gh", "npm", "ssh"].map(name => join(WORKER_BIN, name)));
	});

	test("a shim without a real binary behind it fails with 127", () => {
		rmSync(join(stubs, "gh"));
		const run = spawnSync("bash", ["-c", `. "${ENV_FILE}"; PATH="${WORKER_BIN}:/nonexistent" gh pr view`], { cwd: work, env: workerEnv(), encoding: "utf8" });
		expect(run.status).toBe(127);
	});

	test("a dir put ahead of worker-bin by one command loses that place at the next sourcing in the same shell", () => {
		const ahead = join(sandbox, "ahead");
		mkdirSync(ahead);
		writeFileSync(join(ahead, "gh"), STUB);
		chmodSync(join(ahead, "gh"), 0o755);
		const run = sourced(`export PATH="${ahead}:$PATH"; . "${ENV_FILE}"; gh pr create`);
		expect(run.status).toBe(1);
		expect(run.stderr).toMatch(BLOCKED_MESSAGE);
		expect(run.stdout).toBe("");
	});

	describe.each(["bash", "zsh"] as const)("%s", shell => {
		const pathAfter = (path: string): string[] => {
			const run = spawnSync(shell, ["-fc", `. "${ENV_FILE}"; printf %s "$PATH"`], { cwd: work, env: workerEnv({ PATH: path }), encoding: "utf8" });
			return run.stdout.split(":");
		};
		const homebrew = existsSync("/opt/homebrew/bin") ? ["/opt/homebrew/bin"] : [];

		test("worker-bin goes first, the other entries keep their order, Homebrew's bin is appended last when missing", () => {
			const fake = join(sandbox, "fake");
			put(join(fake, "node"), "#!/bin/sh\n");
			chmodSync(join(fake, "node"), 0o755);
			expect(pathAfter(`${fake}:/usr/bin:/bin`)).toEqual([WORKER_BIN, fake, "/usr/bin", "/bin", ...homebrew]);
			const run = spawnSync(shell, ["-fc", `. "${ENV_FILE}"; command -v node`], { cwd: work, env: workerEnv({ PATH: `${fake}:/usr/bin:/bin` }), encoding: "utf8" });
			expect(run.stdout.trim()).toBe(join(fake, "node"));
		});

		test("Homebrew's bin already on PATH keeps its place and is not added again", () => {
			expect(pathAfter(`${stubs}:/opt/homebrew/bin:/usr/bin:/bin`)).toEqual([WORKER_BIN, stubs, "/opt/homebrew/bin", "/usr/bin", "/bin"]);
			expect(pathAfter(`${stubs}:/usr/bin:/opt/homebrew/bin/:/bin`)).toEqual([WORKER_BIN, stubs, "/usr/bin", "/opt/homebrew/bin/", "/bin"]);
		});
	});

	test("under zsh, sourcing twice keeps one worker-bin and still names the wrapper for GIT_SSH_COMMAND", () => {
		const run = spawnSync("zsh", ["-fc", `. "${ENV_FILE}"; . "${ENV_FILE}"; printf '%s\\n%s' "$GIT_SSH_COMMAND" "$PATH"`], { cwd: work, env: workerEnv(), encoding: "utf8" });
		const [ssh, path] = run.stdout.split("\n");
		expect(ssh).toBe(`'${join(WORKER_BIN, "..", "worker-git-ssh.sh")}'`);
		expect(path.split(":").filter(entry => entry === WORKER_BIN)).toHaveLength(1);
		expect(path.split(":")[0]).toBe(WORKER_BIN);
	});

	test("a second shim directory later on PATH (the installed copy) is skipped, not bounced between", () => {
		const other = join(sandbox, "installed");
		cpSync(WORKER_BIN, join(other, "worker-bin"), { recursive: true });
		cpSync(join(WORKER_BIN, "..", "worker-shim.sh"), join(other, "worker-shim.sh"));
		const run = spawnSync("bash", ["-c", `. "${ENV_FILE}"; npm view x`], { cwd: work, env: workerEnv({ PATH: `${join(other, "worker-bin")}:${stubs}:${process.env.PATH}` }), encoding: "utf8", timeout: 5_000 });
		expect(run.stdout).toBe(reached("npm", ["view", "x"]));
	});
});

describe("indirect invocations", () => {
	test("make fails a write at the shim and lets a read through", () => {
		put(
			join(work, "Makefile"),
			["pr:", "\tgh pr create --fill", "release:", "\tnpm publish", "deploy:", "\tssh host true", "view:", "\tgh pr view 1", "install:", "\tnpm install", ""].join("\n"),
		);
		for (const target of ["pr", "release", "deploy"]) {
			const run = sourced(`make -s ${target}`);
			expect(run.status).not.toBe(0);
			expect(run.stdout).toBe("");
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
		}
		expect(sourced("make -s view").stdout).toBe(reached("gh", ["pr", "view", "1"]));
		expect(sourced("make -s install").stdout).toBe(reached("npm", ["install"]));
	});

	test("a shell script fails a write at the shim", () => {
		put(join(work, "ship.sh"), "#!/bin/sh\ngh pr merge 1\nnpm publish\n");
		const run = sourced("sh ship.sh");
		expect(run.stdout).toBe("");
		expect(run.stderr.match(/blocked by orchestrator-guard/g)).toHaveLength(2);
	});

	test("a package.json script run by bun fails a write at the shim", () => {
		rmSync(join(stubs, "bun"));
		put(join(work, "package.json"), JSON.stringify({ scripts: { pub: "npm publish", pr: "gh pr create", view: "gh pr view 1" } }));
		for (const script of ["pub", "pr"]) {
			const run = sourced(`bun run ${script}`);
			expect(run.status).not.toBe(0);
			expect(run.stdout).not.toContain("stub:");
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
		}
		expect(sourced("bun run view").stdout).toContain(reached("gh", ["pr", "view", "1"]));
	});
});

describe("worker env scratch files", () => {
	test("shells reuse one private per-user dir, so sourcing never leaves a new file behind", () => {
		const tmp = join(sandbox, "tmp");
		const configs = new Set<string>();
		for (let shell = 0; shell < 3; shell++) {
			const run = sourced('printf "%s\\n%s\\n%s\\n" "$GIT_CONFIG_GLOBAL" "$GH_CONFIG_DIR" "$NPM_CONFIG_USERCONFIG"');
			expect(run.status).toBe(0);
			configs.add(run.stdout);
		}
		expect(configs.size).toBe(1);
		const [gitconfig, gh, npmrc] = [...configs][0].trim().split("\n");
		const entries = readdirSync(tmp);
		expect(entries).toHaveLength(1);
		const priv = join(tmp, entries[0]);
		expect(statSync(priv).mode & 0o777).toBe(0o700);
		expect(readdirSync(priv).sort()).toEqual([gitconfig, gh, npmrc].map(path => path.slice(priv.length + 1)).sort());
		expect(readFileSync(gitconfig, "utf8")).toContain("pushInsteadOf");
	});

	test("a private gh dir something wrote into is not reused: the next shell gets an empty one", () => {
		const first = sourced('printf %s "$GH_CONFIG_DIR"').stdout;
		writeFileSync(join(first, "hosts.yml"), "github.com: {}\n");
		const second = sourced('printf %s "$GH_CONFIG_DIR"').stdout;
		expect(second).not.toBe(first);
		expect(readdirSync(second)).toEqual([]);
	});
});

describe("credential withdrawal", () => {
	const SHELLS = ["bash", "zsh"] as const;
	const DUMP = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_CONFIG_DIR", "NPM_CONFIG_USERCONFIG", "NPM_TOKEN", "NODE_AUTH_TOKEN", "SSH_AUTH_SOCK"];
	const ENV_STUB = `#!/bin/sh
dump() { ${DUMP.map(name => `printf '${name}=%s\\n' "\${${name}:-}"`).join("; ")}; }
if [ -n "\${STUB_ENV_OUT:-}" ]; then dump >>"$STUB_ENV_OUT"; else dump; fi
`;
	const REAL = { GH_TOKEN: "gh-real", GITHUB_TOKEN: "github-real", GH_ENTERPRISE_TOKEN: "ghe-real", GITHUB_ENTERPRISE_TOKEN: "githube-real", GH_CONFIG_DIR: "/real/gh", NPM_CONFIG_USERCONFIG: "/real/npmrc", NPM_TOKEN: "npm-real", NODE_AUTH_TOKEN: "node-real", SSH_AUTH_SOCK: "/real/agent.sock" };
	let envStubs = "";

	beforeEach(() => {
		envStubs = join(sandbox, "envstubs");
		mkdirSync(envStubs);
		for (const name of ["gh", "npm", "ssh"]) {
			writeFileSync(join(envStubs, name), ENV_STUB);
			chmodSync(join(envStubs, name), 0o755);
		}
	});

	function parse(stdout: string): Record<string, string> {
		const out: Record<string, string> = {};
		for (const line of stdout.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
		}
		return out;
	}

	function seen(shell: (typeof SHELLS)[number], script: string, extra: Record<string, string> = REAL): Record<string, string> {
		const run = spawnSync(shell, ["-fc", `. "${ENV_FILE}"; ${script}`], { cwd: work, env: workerEnv({ PATH: `${envStubs}:${stubs}:${process.env.PATH}`, ...extra }), encoding: "utf8" });
		return parse(run.stdout);
	}

	describe.each(SHELLS)("%s", shell => {
		test("an absolute-path gh has no token and an empty private config dir", () => {
			const env = seen(shell, `${envStubs}/gh pr create`);
			expect(env.GH_TOKEN).toBe("");
			expect(env.GITHUB_TOKEN).toBe("");
			expect(env.GH_CONFIG_DIR).not.toBe(REAL.GH_CONFIG_DIR);
			expect(statSync(env.GH_CONFIG_DIR).isDirectory()).toBe(true);
			expect(readdirSync(env.GH_CONFIG_DIR)).toEqual([]);
		});

		test("a shimmed gh read sees the saved token and config dir", () => {
			const env = seen(shell, "gh pr view 1");
			expect(env.GH_TOKEN).toBe(REAL.GH_TOKEN);
			expect(env.GITHUB_TOKEN).toBe(REAL.GITHUB_TOKEN);
			expect(env.GH_CONFIG_DIR).toBe(REAL.GH_CONFIG_DIR);
		});

		test("the gh config dir defaults to ~/.config/gh when none was set", () => {
			const env = seen(shell, "gh auth status", { GH_CONFIG_DIR: "", XDG_CONFIG_HOME: "" });
			expect(env.GH_CONFIG_DIR).toBe(join(sandbox, "home", ".config", "gh"));
			expect(env.GH_TOKEN).toBe("");
		});

		test("a gh write is blocked before the real gh whatever the saved values are", () => {
			expect(seen(shell, "gh pr create 2>/dev/null")).toEqual({});
		});

		test("an absolute-path npm publish has no token and an empty userconfig", () => {
			const env = seen(shell, `${envStubs}/npm publish`);
			expect(env.NPM_TOKEN).toBe("");
			expect(env.NODE_AUTH_TOKEN).toBe("");
			expect(env.NPM_CONFIG_USERCONFIG).not.toBe(REAL.NPM_CONFIG_USERCONFIG);
			expect(statSync(env.NPM_CONFIG_USERCONFIG).isFile()).toBe(true);
			expect(statSync(env.NPM_CONFIG_USERCONFIG).size).toBe(0);
		});

		test("a shimmed npm install sees the saved values, a shimmed publish never reaches npm", () => {
			const env = seen(shell, "npm install");
			expect(env.NPM_TOKEN).toBe(REAL.NPM_TOKEN);
			expect(env.NODE_AUTH_TOKEN).toBe(REAL.NODE_AUTH_TOKEN);
			expect(env.NPM_CONFIG_USERCONFIG).toBe(REAL.NPM_CONFIG_USERCONFIG);
			expect(seen(shell, "npm publish 2>/dev/null")).toEqual({});
		});

		test("the npm userconfig defaults to ~/.npmrc when none was set", () => {
			const env = seen(shell, "npm install", { NPM_CONFIG_USERCONFIG: "" });
			expect(env.NPM_CONFIG_USERCONFIG).toBe(join(sandbox, "home", ".npmrc"));
		});

		test("git over the ssh wrapper sees SSH_AUTH_SOCK, a bare absolute ssh does not", () => {
			const out = join(sandbox, `ssh-${shell}.out`);
			seen(shell, "git ls-remote git@example.invalid:r.git >/dev/null 2>&1", { ...REAL, STUB_ENV_OUT: out });
			expect(readFileSync(out, "utf8")).toContain(`SSH_AUTH_SOCK=${REAL.SSH_AUTH_SOCK}\n`);
			const bare = join(sandbox, `bare-${shell}.out`);
			seen(shell, `${envStubs}/ssh host true`, { ...REAL, STUB_ENV_OUT: bare });
			expect(readFileSync(bare, "utf8")).toContain("SSH_AUTH_SOCK=\n");
		});

		test("sourcing again, also from a child shell, leaves the absolute path unauthenticated and the shim authenticated", () => {
			const bare = seen(shell, `. "${ENV_FILE}"; ${shell} -fc '. "${ENV_FILE}"; ${envStubs}/gh'`);
			expect(bare.GH_TOKEN).toBe("");
			expect(readdirSync(bare.GH_CONFIG_DIR)).toEqual([]);
			const shimmed = seen(shell, `. "${ENV_FILE}"; ${shell} -fc '. "${ENV_FILE}"; gh pr view 1'`);
			expect(shimmed.GH_TOKEN).toBe(REAL.GH_TOKEN);
			expect(shimmed.GH_CONFIG_DIR).toBe(REAL.GH_CONFIG_DIR);
		});

		const quote = (args: string[]) => args.map(arg => `'${arg}'`).join(" ");

		const TOKEN_PRINTS: string[][] = [
			["auth", "status", "-t"],
			["auth", "status", "--show-token"],
			["auth", "status", "--show-token=true"],
			["auth", "status", "-at"],
			["auth", "token"],
		];

		test.each(TOKEN_PRINTS)("gh %p is refused before the real gh, so the token is never printed", (...args) => {
			expect(seen(shell, `gh ${quote(args)} 2>/dev/null`)).toEqual({});
		});

		test("gh auth status without a token flag still reaches gh with the saved token", () => {
			for (const args of [["auth", "status"], ["auth", "status", "--hostname", "github.com"], ["auth", "status", "-a"]]) {
				expect(seen(shell, `gh ${quote(args)}`).GH_TOKEN).toBe(REAL.GH_TOKEN);
			}
		});

		test("enterprise tokens are withdrawn from an absolute-path gh and restored for a shimmed read", () => {
			const bare = seen(shell, `${envStubs}/gh pr create`);
			expect(bare.GH_ENTERPRISE_TOKEN).toBe("");
			expect(bare.GITHUB_ENTERPRISE_TOKEN).toBe("");
			const shimmed = seen(shell, "gh pr view 1");
			expect(shimmed.GH_ENTERPRISE_TOKEN).toBe(REAL.GH_ENTERPRISE_TOKEN);
			expect(shimmed.GITHUB_ENTERPRISE_TOKEN).toBe(REAL.GITHUB_ENTERPRISE_TOKEN);
		});

		const wrapper = join(WORKER_BIN, "..", "worker-git-ssh.sh");
		const viaWrapper = (args: string[], out: string) => {
			const run = spawnSync(shell, ["-fc", `. "${ENV_FILE}"; sh "$WRAPPER" "$@"`, "wrapper", ...args], {
				cwd: work,
				env: workerEnv({ PATH: `${envStubs}:${stubs}:${process.env.PATH}`, ...REAL, STUB_ENV_OUT: out, WRAPPER: wrapper }),
				encoding: "utf8",
			});
			return { status: run.status, stderr: run.stderr };
		};
		const GIT_OPTIONS = ["-o", "SendEnv=GIT_PROTOCOL"];

		test.each(["git-upload-pack 'r.git'", "git-upload-archive '/srv/a b/r'", "git-upload-pack '/r;x&y|$z`w`'"])("the ssh wrapper runs ssh with the agent for %p", command => {
			const out = join(sandbox, `wrapper-ok-${shell}.out`);
			const run = viaWrapper([...GIT_OPTIONS, "host", command], out);
			expect(run.status).toBe(0);
			expect(readFileSync(out, "utf8")).toContain(`SSH_AUTH_SOCK=${REAL.SSH_AUTH_SOCK}\n`);
		});

		test.each([
			[["-oSendEnv=GIT_PROTOCOL", "-4", "-6", "host", "git-upload-pack 'r'"]],
			[["-p", "2222", "host", "git-upload-pack 'r'"]],
			[["-p2222", "host", "git-upload-pack 'r'"]],
			[["-G", "host"]],
		])("the ssh wrapper runs ssh for the options git passes: %p", args => {
			const out = join(sandbox, `wrapper-opts-${shell}.out`);
			expect(viaWrapper(args, out).status).toBe(0);
			expect(readFileSync(out, "utf8")).toContain(`SSH_AUTH_SOCK=${REAL.SSH_AUTH_SOCK}\n`);
		});

		const REFUSED_COMMANDS = [
			"touch /tmp/pwned; git-upload-pack 'r'",
			"git-upload-pack 'r'; touch /tmp/pwned",
			"git-upload-pack r",
			"git-upload-pack 'r'$(id)",
			"git-upload-pack 'a' 'b'",
			"git-receive-pack 'r'",
		];
		const REFUSED_OPTIONS = [
			["-o", "ProxyCommand=touch /tmp/pwned"],
			["-oProxyCommand=touch /tmp/pwned"],
			["-o", "SendEnv=OTHER"],
			["-F", "/tmp/config"],
			["-p", "22x"],
			["-p22x"],
			["-o"],
			["-p"],
			["--", "-oProxyCommand=x"],
		];

		test.each(REFUSED_COMMANDS)("the ssh wrapper exits 1 without running ssh for the remote command %p", command => {
			const out = join(sandbox, `wrapper-no-${shell}.out`);
			const run = viaWrapper([...GIT_OPTIONS, "host", command], out);
			expect(run.status).toBe(1);
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
			expect(existsSync(out)).toBe(false);
		});

		test.each(REFUSED_OPTIONS)("the ssh wrapper exits 1 without running ssh for the options %p", (...options) => {
			const out = join(sandbox, `wrapper-opt-no-${shell}.out`);
			const run = viaWrapper([...options, "host", "git-upload-pack 'r'"], out);
			expect(run.status).toBe(1);
			expect(run.stderr).toMatch(BLOCKED_MESSAGE);
			expect(existsSync(out)).toBe(false);
		});

		const REFUSED_SHAPES: string[][] = [["-G", "host", "git-upload-pack 'r'"], ["host"], ["host", "git-upload-pack 'r'", "extra"]];

		test.each(REFUSED_SHAPES)("the ssh wrapper refuses the argument list %p", (...args) => {
			const out = join(sandbox, `wrapper-shape-${shell}.out`);
			expect(viaWrapper(args, out).status).toBe(1);
			expect(existsSync(out)).toBe(false);
		});

		test("git ls-remote with an --upload-pack that smuggles a command never runs it over ssh, a plain one still reaches ssh", () => {
			const bin = join(sandbox, "execssh");
			const log = join(sandbox, `exec-${shell}.log`);
			const marker = join(sandbox, `pwned-${shell}`);
			put(join(bin, "ssh"), '#!/bin/sh\n[ "$1" = -G ] && exit 0\necho run >>"$STUB_LOG"\nfor a; do last=$a; done\nexec sh -c "$last"\n');
			chmodSync(join(bin, "ssh"), 0o755);
			const lsRemote = (flags: string) => spawnSync(shell, ["-fc", `. "${ENV_FILE}"; git ls-remote ${flags} ssh://deploy@example.invalid/srv/repo.git`], { cwd: work, env: workerEnv({ PATH: `${bin}:${stubs}:${process.env.PATH}`, ...REAL, STUB_LOG: log }), encoding: "utf8" });
			const smuggled = lsRemote(`--upload-pack='touch ${marker}; git-upload-pack'`);
			expect(smuggled.status).not.toBe(0);
			expect(existsSync(marker)).toBe(false);
			expect(existsSync(log)).toBe(false);
			lsRemote("");
			expect(readFileSync(log, "utf8")).toBe("run\n");
		});

		describe("sourced through a symlink or from a copy without worker-bin", () => {
			const harness = () => join(sandbox, "h");
			const lone = () => join(sandbox, "lone");
			const home = () => join(sandbox, "home");

			beforeEach(() => {
				mkdirSync(harness());
				for (const name of ["worker-env.sh", "worker-shim.sh", "worker-git-ssh.sh"]) cpSync(join(WORKER_BIN, "..", name), join(harness(), name));
				cpSync(WORKER_BIN, join(harness(), "worker-bin"), { recursive: true });
				mkdirSync(lone());
				cpSync(ENV_FILE, join(lone(), "worker-env.sh"));
			});

			const bin = (script: string, cwd: string, line: string) => {
				const run = spawnSync(shell, ["-fc", `${line}; ${script}`], { cwd, env: workerEnv(), encoding: "utf8" });
				return run.stdout;
			};

			test.each([
				["an absolute link", () => symlink(join(harness(), "worker-env.sh"), join(sandbox, "l", "env.sh")), () => `. "${join(sandbox, "l", "env.sh")}"`, () => sandbox],
				["a relative link sourced by relative path", () => symlink("../h/worker-env.sh", join(sandbox, "l", "env.sh")), () => ". ./env.sh", () => join(sandbox, "l")],
				[
					"a chain of relative links",
					() => {
						symlink("../h/worker-env.sh", join(sandbox, "l", "env.sh"));
						symlink("../l/env.sh", join(sandbox, "m", "env2.sh"));
					},
					() => ". m/env2.sh",
					() => sandbox,
				],
				["a link in the working directory sourced without a slash", () => symlink("h/worker-env.sh", join(sandbox, "env.sh")), () => "PATH=.:$PATH; . env.sh", () => sandbox],
			])("%s finds the shim directory next to the real file", (_name, link, line, cwd) => {
				mkdirSync(join(sandbox, "l"), { recursive: true });
				mkdirSync(join(sandbox, "m"), { recursive: true });
				link();
				expect(realpathSync(bin('printf %s "$ORCH_GUARD_WORKER_BIN"', cwd(), line()))).toBe(realpathSync(join(harness(), "worker-bin")));
			});

			test("a copy without worker-bin beside it falls back to ~/.omp/agent/harness", () => {
				mkdirSync(join(home(), ".omp", "agent"), { recursive: true });
				cpSync(harness(), join(home(), ".omp", "agent", "harness"), { recursive: true });
				expect(bin('printf %s "$ORCH_GUARD_WORKER_BIN"', work, `. "${join(lone(), "worker-env.sh")}"`)).toBe(join(home(), ".omp", "agent", "harness", "worker-bin"));
			});

			test("no shim directory anywhere still withdraws the gh, npm and ssh credentials", () => {
				const out = join(sandbox, `nobin-${shell}.out`);
				const run = spawnSync(shell, ["-fc", `. "${join(lone(), "worker-env.sh")}"; ${envStubs}/gh; ${envStubs}/npm; ${envStubs}/ssh; printf 'BIN=%s\\n' "\${ORCH_GUARD_WORKER_BIN:-}"`], {
					cwd: work,
					env: workerEnv({ PATH: `${envStubs}:${stubs}:${process.env.PATH}`, ...REAL, GH_ENTERPRISE_TOKEN: "x", GITHUB_ENTERPRISE_TOKEN: "y", STUB_ENV_OUT: out }),
					encoding: "utf8",
				});
				expect(run.stdout.trim()).toBe("BIN=");
				const dumped = readFileSync(out, "utf8");
				for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "SSH_AUTH_SOCK"]) {
					expect(dumped).toContain(`${name}=\n`);
					expect(dumped).not.toMatch(new RegExp(`${name}=.`));
				}
				expect(dumped).not.toContain(REAL.GH_CONFIG_DIR);
				expect(dumped).not.toContain(REAL.NPM_CONFIG_USERCONFIG);
			});
		});
	});
});
