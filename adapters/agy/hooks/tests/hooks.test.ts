import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isReadOnlyShell } from "../../../../agent/harness/hosts/session.ts";

const ADAPTER = resolve(import.meta.dir, "..", "..");
const BUN = process.execPath;
let PLUGIN_ROOT = "";
const NOT_DOTZ = { DOTZ_RUNTIME: "", DOTZ_LANE: "", DOTZ_ORCHESTRATOR: "", DOTZ_AGY_HOOK: "", DONE_GATE_DISABLED: "" };
const LANE = { DOTZ_AGY_HOOK: "1", DOTZ_LANE: "lane-1" };

let tempRoot = "";
let pluginData = "";
let repoDir = "";

function runHookScript(script: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): Record<string, unknown> {
	const out = execFileSync(BUN, [join(ADAPTER, "hooks", script)], {
		cwd: ADAPTER,
		input: JSON.stringify(payload),
		encoding: "utf8",
		env: { ...process.env, ...NOT_DOTZ, PLUGIN_ROOT, PLUGIN_DATA: pluginData, ...extraEnv },
	});
	return JSON.parse(out.trim()) as Record<string, unknown>;
}

function initTempGitRepo(): string {
	const dir = join(tempRoot, "repo");
	mkdirSync(dir, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	writeFileSync(join(dir, "app.ts"), "export function add(a: number, b: number): number {\n\treturn a + b;\n}\n", "utf8");
	git("add", "app.ts");
	git("commit", "-q", "-m", "init");
	return dir;
}

function writeTranscript(userText: string, replyText: string, extraSteps: Record<string, unknown>[] = []): string {
	const path = join(tempRoot, "transcript.jsonl");
	const lines = [
		JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>` }),
		...extraSteps.map((s) => JSON.stringify(s)),
		JSON.stringify({ step_index: 10, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: replyText, tool_calls: [] }),
	];
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
	return path;
}

beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "agy-harness-test-"));
	PLUGIN_ROOT = join(tempRoot, "plugin");
	mkdirSync(PLUGIN_ROOT);
	pluginData = join(tempRoot, "data");
	repoDir = initTempGitRepo();
});

afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

function machineRulesOn(): void {
	mkdirSync(join(pluginData, "harness"), { recursive: true });
	writeFileSync(join(pluginData, "harness", "machine-rules.json"), '{"bunOnly": true, "noChrome": true}\n', "utf8");
}

describe("PreToolUse guards", () => {
	test("the machine rules are off without machine-rules.json, and no hook creates it", () => {
		for (const [id, command] of [["t1", "npm install left-pad"], ["t2", 'open -a "Google Chrome" https://example.com']]) {
			const result = runHookScript("pre-tool-use.ts", { conversationId: "c0", cwd: repoDir, toolCall: { id, name: "run_command", args: { CommandLine: command } } });
			expect(result.decision).toBe("allow");
		}
		expect(existsSync(join(pluginData, "harness", "machine-rules.json"))).toBe(false);
	});

	test("blocks npm install and allows bun install where machine-rules.json turns bunOnly on", () => {
		machineRulesOn();
		const blocked = runHookScript("pre-tool-use.ts", {
			conversationId: "c1",
			cwd: repoDir,
			toolCall: { id: "t1", name: "run_command", args: { CommandLine: "npm install left-pad" } },
		});
		expect(blocked.decision).toBe("deny");
		expect(String(blocked.reason)).toContain("bun");

		const allowed = runHookScript("pre-tool-use.ts", {
			conversationId: "c1",
			cwd: repoDir,
			toolCall: { id: "t2", name: "run_command", args: { CommandLine: "bun install" } },
		});
		expect(allowed.decision).toBe("allow");
	});

	test("blocks Google Chrome.app launch where machine-rules.json turns noChrome on", () => {
		machineRulesOn();
		const blocked = runHookScript("pre-tool-use.ts", {
			conversationId: "c2",
			cwd: repoDir,
			toolCall: { id: "t1", name: "run_command", args: { CommandLine: 'open -a "Google Chrome" https://example.com' } },
		});
		expect(blocked.decision).toBe("deny");
		expect(String(blocked.reason)).toContain("Chrome");
	});

	test("blocks protected path deletion and rm -rf glob", () => {
		const ssh = runHookScript("pre-tool-use.ts", {
			conversationId: "c3",
			cwd: repoDir,
			toolCall: { id: "t1", name: "run_command", args: { CommandLine: "rm -rf ~/.ssh" } },
		});
		expect(ssh.decision).toBe("deny");

		const glob = runHookScript("pre-tool-use.ts", {
			conversationId: "c3",
			cwd: repoDir,
			toolCall: { id: "t2", name: "run_command", args: { CommandLine: "rm -rf /tmp/foo-*" } },
		});
		expect(glob.decision).toBe("deny");
	});

	test("blocks verify manifest writes", () => {
		const manifest = runHookScript("pre-tool-use.ts", {
			conversationId: "c4",
			cwd: repoDir,
			toolCall: { id: "t2", name: "write_file", args: { Path: join(repoDir, ".omp/verify/runs/r1/manifest.json"), Content: "{}" } },
		});
		expect(manifest.decision).toBe("deny");
	});

	test("blocks sleep polling loop", () => {
		const poll = runHookScript("pre-tool-use.ts", {
			conversationId: "c5",
			cwd: repoDir,
			toolCall: { id: "t1", name: "run_command", args: { CommandLine: "while true; do sleep 5; ls; done" } },
		});
		expect(poll.decision).toBe("deny");
	});

	test("enforces L1 whole-suite refusal, injects concise worker.md footer, and skips browser/image-generator", () => {
		const wholeSuite = runHookScript("pre-tool-use.ts", {
			conversationId: "c6",
			cwd: repoDir,
			toolCall: { id: "t1", name: "invoke_subagent", args: { TypeName: "self", Role: "Coder", Prompt: "Fix app.ts and run the whole test suite." } },
		});
		expect(wholeSuite.decision).toBe("deny");
		expect(String(wholeSuite.reason)).toContain("whole test suite");

		const good = runHookScript("pre-tool-use.ts", {
			conversationId: "c6",
			cwd: repoDir,
			toolCall: {
				id: "t2",
				name: "invoke_subagent",
				args: { TypeName: "self", Role: "Coder", Workspace: "share", Prompt: `Edit ${repoDir}/app.ts and run bun test app.test.ts.` },
			},
		});
		expect(good.decision).toBe("allow");
		const overwrite = good.overwrite as { Prompt?: string };
		expect(overwrite?.Prompt).toContain("[orchestrator-guard]");
		expect(overwrite?.Prompt).toContain("skill://ulw/worker.md");
		expect(overwrite?.Prompt).not.toContain(repoDir);

		const browser = runHookScript("pre-tool-use.ts", {
			conversationId: "c6",
			cwd: repoDir,
			toolCall: { id: "t3", name: "invoke_subagent", args: { TypeName: "browser", Role: "Browser", Prompt: "Open https://example.com" } },
		});
		expect(browser.decision).toBe("allow");
		expect(browser.overwrite).toBeUndefined();
	});

	test("blocks git push only on repeated unresolved mistakes and allows non-publish external commands", () => {
		const conv = "c-mistakes";
		const env = { ...process.env, PLUGIN_ROOT, PLUGIN_DATA: pluginData };

		// First-time mistake does not block git push (P1)
		execFileSync(BUN, [join(ADAPTER, "hooks", "gate-ctl.ts"), "mistake", "open", "--conversation", conv, "--text", "forgot null check"], { env });
		const pushFirst = runHookScript("pre-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "m1", name: "run_command", args: { CommandLine: "git push origin main" } },
		});
		expect(pushFirst.decision).toBe("allow");

		// Repeated mistake blocks git push, but allows non-publish curl (regression for externalAction publish arg bug)
		execFileSync(BUN, [join(ADAPTER, "hooks", "gate-ctl.ts"), "mistake", "open", "--conversation", conv, "--text", "forgot null check", "--repeat"], { env });
		const curlAllowed = runHookScript("pre-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "m2", name: "run_command", args: { CommandLine: "curl https://example.com" } },
		});
		expect(curlAllowed.decision).toBe("allow");

		const pushBlocked = runHookScript("pre-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "m3", name: "run_command", args: { CommandLine: "git push origin main" } },
		});
		expect(pushBlocked.decision).toBe("deny");
		expect(String(pushBlocked.reason)).toContain("unresolved mistakes");
	});

	test("blocks 4th identical bash failure after 3 consecutive failures", () => {
		const conv = "c-streak";
		for (let i = 1; i <= 3; i++) {
			const pre = runHookScript("pre-tool-use.ts", {
				conversationId: conv,
				cwd: repoDir,
				toolCall: { id: `f${i}`, name: "run_command", args: { CommandLine: "bun test foo.test.ts" } },
			});
			expect(pre.decision).toBe("allow");
			runHookScript("post-tool-use.ts", {
				conversationId: conv,
				cwd: repoDir,
				toolCall: { id: `f${i}`, name: "run_command", args: { CommandLine: "bun test foo.test.ts" } },
				error: "exit status 1\nAssertionError: expected 1 to be 2",
			});
		}
		const fourth = runHookScript("pre-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "f4", name: "run_command", args: { CommandLine: "bun test bar.test.ts" } },
		});
		expect(fourth.decision).toBe("deny");
	});
});

describe("Real-time feedback + Stop Done-Gate end-to-end", () => {
	test("enforces escape/forms edit feedback, verification floor, reply checks, and allows markdown", () => {
		const conv = "c-e2e";
		const appPath = join(repoDir, "app.ts");

		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });

		// PreToolUse captures baseline before edit
		runHookScript("pre-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } },
		});

		// Introduce disallowed comment + net new `any`
		writeFileSync(appPath, "export function add(a: any, b: number): number {\n\t// adds two numbers\n\treturn a + b;\n}\n", "utf8");

		runHookScript("post-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } },
		});

		// PreInvocation drains real-time feedback without ULW nudge on a single-file LIGHT edit (D4)
		const preInv = runHookScript("pre-invocation.ts", { conversationId: conv, cwd: repoDir });
		const steps = preInv.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
		expect(Array.isArray(steps)).toBe(true);
		expect(steps[0].systemMessage.systemMessage).toContain("done-gate edit feedback");
		expect(steps[0].systemMessage.systemMessage).not.toContain("has not read the `ulw` skill");

		// Stop refuses due to comment + `any`
		const transcript1 = writeTranscript("함수를 수정해줘", "## 수정 완료\n\n**완료**했습니다.\n\n| 항목 | 결과 |\n|---|---|\n| add | 통과 |");
		const stop1 = runHookScript("stop.ts", {
			conversationId: conv,
			workspacePaths: [repoDir],
			cwd: repoDir,
			transcriptPath: transcript1,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(stop1.decision).toBe("continue");
		expect(String(stop1.reason)).toContain("New comment refused");
		expect(String(stop1.reason)).toContain("app.ts:2");

		// Fix comment & `any` cleanly, but do not run verification yet
		writeFileSync(appPath, "export function add(a: number, b: number): number {\n\treturn a + b + 0;\n}\n", "utf8");
		runHookScript("post-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "e2", name: "edit_file", args: { Path: appPath } },
		});

		// Stop refuses once for self-verification floor
		const stopFloor = runHookScript("stop.ts", {
			conversationId: conv,
			workspacePaths: [repoDir],
			cwd: repoDir,
			transcriptPath: transcript1,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(stopFloor.decision).toBe("continue");
		expect(String(stopFloor.reason)).toContain("no verification command ran");

		// Run verification command -> floor satisfied
		runHookScript("post-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "v1", name: "run_command", args: { CommandLine: "bun test" } },
		});

		// Markdown reply (bold, heading, table) in Korean passes cleanly (plain-text ban disabled!)
		const stopClean = runHookScript("stop.ts", {
			conversationId: conv,
			workspacePaths: [repoDir],
			cwd: repoDir,
			transcriptPath: transcript1,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(stopClean.decision).toBeUndefined();
	});

	test("reply gates catch wrong language, prose question, and unfixed leftover", () => {
		const conv = "c-reply";
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });

		// English reply to Korean user + prose question
		const tBad = writeTranscript("이 코드 정리해줘", "Applied the fix. Should I push this now?");
		const sBad = runHookScript("stop.ts", {
			conversationId: conv,
			cwd: repoDir,
			transcriptPath: tBad,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(sBad.decision).toBe("continue");
		expect(String(sBad.reason)).toContain("report:language");
		expect(String(sBad.reason)).toContain("ask_question");

		// Second attempt on same turn is allowed (reply refusal is once per turn)
		const sSecond = runHookScript("stop.ts", {
			conversationId: conv,
			cwd: repoDir,
			transcriptPath: tBad,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(sSecond.decision).toBeUndefined();
	});

	test("nudges ulw only after editing more than three source files (D4)", () => {
		const conv = "c-ulw-d4";
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });

		for (let i = 1; i <= 3; i++) {
			const file = join(repoDir, `f${i}.ts`);
			writeFileSync(file, `export const v${i} = ${i};\n`, "utf8");
			runHookScript("post-tool-use.ts", {
				conversationId: conv,
				cwd: repoDir,
				toolCall: { id: `w${i}`, name: "write_file", args: { Path: file } },
			});
		}
		const afterThree = runHookScript("pre-invocation.ts", { conversationId: conv, cwd: repoDir });
		expect(afterThree.injectSteps).toBeUndefined();

		const fourth = join(repoDir, "f4.ts");
		writeFileSync(fourth, "export const v4 = 4;\n", "utf8");
		runHookScript("post-tool-use.ts", {
			conversationId: conv,
			cwd: repoDir,
			toolCall: { id: "w4", name: "write_file", args: { Path: fourth } },
		});
		const afterFour = runHookScript("pre-invocation.ts", { conversationId: conv, cwd: repoDir });
		const steps = afterFour.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
		expect(Array.isArray(steps)).toBe(true);
		expect(steps[0].systemMessage.systemMessage).toContain("ulw");
	});

	test("ignores external commits in untouched repos while still checking files written by this session's shell", () => {
		const conv = "c-external";
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });

		const externalFile = join(repoDir, "other.ts");
		writeFileSync(externalFile, "export function sub(a: any, b: number): number {\n\t// external comment\n\treturn a - b;\n}\n", "utf8");
		execFileSync("git", ["-C", repoDir, "add", "other.ts"], { stdio: "ignore" });
		execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "external session commit"], { stdio: "ignore" });

		const transcript = writeTranscript("확인해줘", "확인 완료했습니다.");
		const stopArgs = { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" };
		expect(runHookScript("stop.ts", stopArgs).decision).toBeUndefined();

		const shellCall = { conversationId: conv, cwd: repoDir, toolCall: { id: "sh1", name: "run_command", args: { CommandLine: "cat > shell-out.ts" } } };
		runHookScript("pre-tool-use.ts", shellCall);
		writeFileSync(join(repoDir, "shell-out.ts"), "export const x: any = 1;\n", "utf8");
		runHookScript("post-tool-use.ts", shellCall);
		const stopOwnShell = runHookScript("stop.ts", stopArgs);
		expect(stopOwnShell.decision).toBe("continue");
		expect(String(stopOwnShell.reason)).toContain("shell-out.ts:1");
		expect(String(stopOwnShell.reason)).not.toContain("other.ts");
	});

	test("honors USER_CANCELED and gate-ctl waive", () => {
		const conv = "c-waive";
		const tBad = writeTranscript("정리해줘", "Should I push this?");
		const canceled = runHookScript("stop.ts", {
			conversationId: conv,
			cwd: repoDir,
			transcriptPath: tBad,
			terminationReason: "USER_CANCELED",
		});
		expect(canceled.decision).toBeUndefined();

		execFileSync(BUN, [join(ADAPTER, "hooks", "gate-ctl.ts"), "waive", "--conversation", conv, "--reason", "owner ok"], {
			env: { ...process.env, PLUGIN_ROOT, PLUGIN_DATA: pluginData },
		});
		const waived = runHookScript("stop.ts", {
			conversationId: conv,
			cwd: repoDir,
			transcriptPath: tBad,
			terminationReason: "NO_TOOL_CALL",
		});
		expect(waived.decision).toBeUndefined();
	});

	test("lets the same unresolved finding through after one refusal and logs what it left", () => {
		const conv = "c-cap";
		const appPath = join(repoDir, "app.ts");
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });
		runHookScript("pre-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } });
		writeFileSync(appPath, "export function add(a: number, b: number): number {\n\t// adds two numbers\n\treturn a + b;\n}\n", "utf8");
		const transcript = writeTranscript("함수를 수정해줘", "수정했습니다.");
		const stop = () => runHookScript("stop.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" });
		expect(stop().decision).toBe("continue");
		expect(stop().decision).toBeUndefined();
		const log = readFileSync(join(pluginData, "harness", "logs", "agy-hooks-errors.log"), "utf8");
		expect(log).toContain("Stop notice");
		expect(log).toContain("app.ts:2");
	});
});

describe("State and dotz sessions", () => {
	test("a broken conversation state file is replaced by fresh state with one log line", () => {
		mkdirSync(join(pluginData, "state"), { recursive: true });
		writeFileSync(join(pluginData, "state", "c-broken.json"), '{"version":2,"baselines":{"');
		const ls = { conversationId: "c-broken", cwd: "/tmp", toolCall: { id: "t2", name: "run_command", args: { CommandLine: "ls" } } };
		expect(runHookScript("pre-tool-use.ts", ls).decision).toBe("allow");
		const log = readFileSync(join(pluginData, "harness", "logs", "agy-hooks-errors.log"), "utf8");
		expect(log.match(/fresh state/g)?.length).toBe(1);
		expect(JSON.parse(readFileSync(join(pluginData, "state", "c-broken.json"), "utf8")).version).toBe(2);
	});

	test("in a dotz lane the repeat guard keeps denying where it would escalate to force_ask", () => {
		const view = (conv: string, i: number, env: Record<string, string> = {}) =>
			runHookScript("pre-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: `v${i}`, name: "view_file", args: { AbsolutePath: join(repoDir, "app.ts") } } }, env);
		const last = (conv: string, env: Record<string, string> = {}) => {
			for (let i = 0; i < 11; i++) view(conv, i, env);
			return view(conv, 11, env).decision;
		};
		expect(last("c-repeat")).toBe("force_ask");
		expect(last("c-repeat-lane", LANE)).toBe("deny");
	});

	test("in a dotz lane a worker brief may ask for the whole suite and gets no ulw footer", () => {
		const call = { conversationId: "c-brief", cwd: repoDir, toolCall: { id: "t1", name: "invoke_subagent", args: { TypeName: "self", Role: "Coder", Prompt: "Fix app.ts and run the whole test suite." } } };
		expect(runHookScript("pre-tool-use.ts", call).decision).toBe("deny");
		const lane = runHookScript("pre-tool-use.ts", call, LANE);
		expect(lane.decision).toBe("allow");
		const prompt = String((lane.overwrite as { Prompt?: string }).Prompt);
		expect(prompt).toContain("[orchestrator-guard]");
		expect(prompt).not.toContain("worker.md");
	});

	test("in a dotz lane session start keeps the baseline but does not sync the plugin, and edits get no ulw nudge", () => {
		const conv = "c-lane";
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir }, LANE);
		expect(readdirSync(PLUGIN_ROOT)).toEqual([]);
		expect(existsSync(join(pluginData, "sync-state.json"))).toBe(false);
		expect(Object.keys(JSON.parse(readFileSync(join(pluginData, "state", `${conv}.json`), "utf8")).baselines)).toHaveLength(1);
		for (let i = 1; i <= 4; i++) {
			const file = join(repoDir, `f${i}.ts`);
			writeFileSync(file, `export const v${i} = ${i};\n`, "utf8");
			runHookScript("post-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: `w${i}`, name: "write_file", args: { Path: file } } }, LANE);
		}
		expect(runHookScript("pre-invocation.ts", { conversationId: conv, cwd: repoDir }, LANE).injectSteps).toBeUndefined();
	});

	test("in a dotz lane a reply card passes the stop; the same reply outside dotz is refused", () => {
		const reply = "[ask]\n결정: 배포 · 지금 배포할까요?";
		const stop = (conv: string, env: Record<string, string> = {}) => {
			runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir }, env);
			return runHookScript("stop.ts", { conversationId: conv, cwd: repoDir, transcriptPath: writeTranscript("배포 준비해줘", reply), terminationReason: "NO_TOOL_CALL" }, env);
		};
		expect(stop("c-card-lane", LANE)).toEqual({});
		const refused = stop("c-card");
		expect(refused.decision).toBe("continue");
		expect(String(refused.reason)).toContain("ask:question");
	});

	test("DONE_GATE_DISABLED=1 lets a stop with a finding through", () => {
		const conv = "c-disabled";
		const appPath = join(repoDir, "app.ts");
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir });
		runHookScript("pre-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } });
		writeFileSync(appPath, "export function add(a: number, b: number): number {\n\t// adds two numbers\n\treturn a + b;\n}\n", "utf8");
		const input = { conversationId: conv, cwd: repoDir, transcriptPath: writeTranscript("함수를 수정해줘", "수정했습니다."), terminationReason: "NO_TOOL_CALL" };
		expect(runHookScript("stop.ts", input, { DONE_GATE_DISABLED: "1" })).toEqual({});
		expect(runHookScript("stop.ts", input).decision).toBe("continue");
	});

	test("isReadOnlyShell allows pure inspection and fails closed on write flags, redirects, dynamic heads and unclosed syntax", () => {
		for (const safe of [
			"",
			"ls -la",
			"rg -n 'export' src/",
			"rg foo 2>/dev/null | head -n 20",
			"git status -sb 2>&1",
			"git -C /tmp/repo log -n 5 --oneline",
			"git branch --list 'feat/*'",
			"find . -maxdepth 3 -name '*.ts'",
			"fd -e ts",
			"sort -u file.txt | wc -l",
		]) {
			expect(isReadOnlyShell(safe)).toBe(true);
		}
		for (const unsafe of [
			"echo hi > out.ts",
			"echo hi >& out.ts",
			"echo hi &>> out.ts",
			"echo hi > $OUT",
			"fd -x rm",
			"fd -X bun",
			"sort -o out.txt file.txt",
			"sort -uo out.txt file.txt",
			"rg --pre sh foo",
			"find . -delete",
			"find . -exec rm {} +",
			"git -c core.editor=sh status",
			"git diff --output=patch.diff",
			"git grep -O vim foo",
			"git branch new-branch",
			"git tag v1",
			"echo $(touch pwn.ts)",
			"cat <<EOF\nhi\nEOF",
			"diff <(ls) <(ls)",
			"$CMD args",
			"ls 'unclosed",
			"bun test",
		]) {
			expect(isReadOnlyShell(unsafe)).toBe(false);
		}
	});

	test("read-only run_command skips probeShell, empty error string counts as exit 0, and baseTexts stay in .texts.json", () => {
		const conv = "c-perf";
		const appPath = join(repoDir, "app.ts");
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir }, LANE);

		for (let i = 1; i <= 4; i++) {
			const call = { conversationId: conv, cwd: repoDir, toolCall: { id: `ls-${i}`, name: "run_command", args: { CommandLine: "ls -la" } }, error: "" };
			expect(runHookScript("pre-tool-use.ts", call, LANE).decision).toBe("allow");
			const midState = JSON.parse(readFileSync(join(pluginData, "state", `${conv}.json`), "utf8"));
			expect(Object.keys(midState.shellProbes)).toHaveLength(0);
			runHookScript("post-tool-use.ts", call, LANE);
		}

		runHookScript("pre-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } }, LANE);
		writeFileSync(appPath, "export function add(a: number, b: number): number {\n\t// comment in lane\n\treturn a + b;\n}\n", "utf8");
		runHookScript("post-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } }, LANE);

		const mainState = JSON.parse(readFileSync(join(pluginData, "state", `${conv}.json`), "utf8"));
		for (const baseline of Object.values(mainState.baselines) as Array<{ baseTexts: Record<string, unknown> }>) {
			expect(baseline.baseTexts).toEqual({});
		}
		expect(existsSync(join(pluginData, "state", `${conv}.texts.json`))).toBe(true);
		expect(runHookScript("pre-invocation.ts", { conversationId: conv, cwd: repoDir }, LANE).injectSteps).toBeUndefined();

		const transcript = writeTranscript("수정해줘", "수정했어요.");
		expect(runHookScript("stop.ts", { conversationId: conv, cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" }, LANE).decision).toBe("continue");
	});

	test("mcp_dotz_dotz_search and mcp_dotz_dotz_find do not satisfy the verification floor", () => {
		const conv = "c-search-floor";
		const appPath = join(repoDir, "app.ts");
		runHookScript("session-start.ts", { conversationId: conv, workspacePaths: [repoDir], cwd: repoDir }, LANE);
		runHookScript("pre-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } }, LANE);
		writeFileSync(appPath, "export function add(a: number, b: number): number {\n\treturn a + b + 1;\n}\n", "utf8");
		runHookScript("post-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "e1", name: "edit_file", args: { Path: appPath } } }, LANE);
		runHookScript("post-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "s1", name: "mcp_dotz_dotz_search", args: { pattern: "add" } } }, LANE);
		runHookScript("post-tool-use.ts", { conversationId: conv, cwd: repoDir, toolCall: { id: "f1", name: "mcp_dotz_dotz_find", args: { pattern: "*.ts" } } }, LANE);

		const transcript = writeTranscript("수정해줘", "수정했어요.");
		const stop = runHookScript("stop.ts", { conversationId: conv, cwd: repoDir, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" }, LANE);
		expect(stop.decision).toBe("continue");
		expect(String(stop.reason)).toContain("no verification command ran");
	});
});
