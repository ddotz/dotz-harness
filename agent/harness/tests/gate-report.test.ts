import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deliveryText } from "../peers/bus.ts";
import { resumedText } from "../restart/restart.ts";
import { askedScriptOf, promptScriptOf, reportFindings, scriptOf } from "../gate/report.ts";
import { commitGate, edit, fixture, otherNotices, releaseCheck, rows, session, stops, useGateFixtures, waitForFile } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const KOREAN_PROMPT = "src/a.ts 의 상수를 고쳐 주세요";
const KOREAN_REPLY = "상수를 고쳤고 테스트도 돌렸습니다.";
const KOREAN_REPORT = "상수를 2로 고쳤고 check 검사도 통과했습니다. 남은 일은 없습니다.";
const ENGLISH_REPLY = "I changed the constant and ran the tests.";
const text = (value: string) => ({ type: "text", text: value });

async function say(s: Session, value: string): Promise<void> {
	const handler = s.registered.handlers.assistant_message;
	if (!handler) throw new Error("no assistant_message handler registered");
	await handler({ message: { content: [text(value)] } }, s.ctx);
}

const markerOf = (fx: Fixture): string => join(fx.base, "check-ok");

async function refusedForCheck(fx: Fixture, reply: string): Promise<Session> {
	commitGate(fx, { checks: [{ name: "check", command: `test -f "${markerOf(fx)}"`, paths: ["src/**"] }] });
	const s = session(fx);
	await s.prompt(KOREAN_PROMPT);
	await s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", "export const a = 2;\n");
	await say(s, reply);
	const first = await s.stop();
	expect(first?.reason).toContain('check "check" failed');
	await Bun.write(markerOf(fx), "ok");
	return s;
}

describe("scriptOf: the script a text is written in", () => {
	test("Korean with English identifiers and backticked paths stays hangul", () => {
		expect(scriptOf("`src/a.ts` 파일의 findings 함수를 고쳤고 getUser 와 setUser 도 정리했습니다")).toBe("hangul");
		expect(scriptOf("/tmp/work/out.log 를 보면 build 가 실패했습니다 https://example.com/a/b")).toBe("hangul");
	});

	test("a lone jamo is hangul", () => {
		expect(scriptOf("ㄱ")).toBe("hangul");
	});

	test("English with one Korean word is latin", () => {
		expect(scriptOf("The fix is in place and verified 확인")).toBe("latin");
	});

	test("code, paths and URLs alone have no script", () => {
		expect(scriptOf("```ts\nconst answer = 42;\n```")).toBeUndefined();
		expect(scriptOf("`bun test` src/a/b.ts https://example.com/x")).toBeUndefined();
		expect(scriptOf("123 456 !?")).toBeUndefined();
		expect(scriptOf("")).toBeUndefined();
	});

	test("fenced code does not count, the prose around it does", () => {
		expect(scriptOf("완료했습니다.\n```ts\nexport const finishedEverythingAlready = true;\nexport const another = 1;\n```")).toBe("hangul");
	});

	test("kana, han and cyrillic are told apart", () => {
		expect(scriptOf("これは変更の報告です")).toBe("kana");
		expect(scriptOf("这是修改的报告")).toBe("han");
		expect(scriptOf("Это отчёт об изменениях")).toBe("cyrillic");
	});

	test("a technical Korean reply with more English words than Korean ones is still hangul", () => {
		expect(scriptOf("worker-shell 검사와 guard-hook tests 를 다시 돌렸고 typecheck lint 모두 통과했습니다")).toBe("hangul");
	});
});

describe("promptScriptOf: the language a user prompt shows", () => {
	test("any Korean letter decides it, also over a pasted English log", () => {
		expect(promptScriptOf("이거 왜 실패해?\nError: Cannot find module './build/index.js' imported from the runner at startup")).toBe("hangul");
		expect(promptScriptOf("ㄱ")).toBe("hangul");
	});

	test("a short latin prompt leaves the language as it was; a real English sentence sets it", () => {
		expect(promptScriptOf("ok")).toBeUndefined();
		expect(promptScriptOf("go `bun test`")).toBeUndefined();
		expect(promptScriptOf("Please fix the failing test in the parser module")).toBe("latin");
	});
});

describe("reportFindings: the pieces", () => {
	test("a blank or missing reply has no finding", () => {
		expect(reportFindings({ reply: undefined, user: "hangul", blocked: false, waited: '"tests" passed' })).toEqual([]);
		expect(reportFindings({ reply: "  \n", user: "hangul", blocked: false, waited: '"tests" passed' })).toEqual([]);
	});

	test("the language finding names both languages; nothing is found on a stop something else refuses", () => {
		const [language] = reportFindings({ reply: ENGLISH_REPLY, user: "hangul", blocked: false });
		expect(language.class).toBe("language");
		expect(language.message).toContain("written in English, but the user writes in Korean");
		expect(reportFindings({ reply: ENGLISH_REPLY, user: "hangul", blocked: true })).toEqual([]);
		expect(reportFindings({ reply: KOREAN_REPLY, user: "hangul", blocked: true, waited: '"tests" passed' })).toEqual([]);
	});

	test("a reply in the user's language has no finding unless it answers a wait", () => {
		expect(reportFindings({ reply: KOREAN_REPLY, user: "hangul", blocked: false })).toEqual([]);
		const [found] = reportFindings({ reply: KOREAN_REPLY, user: "hangul", blocked: false, waited: '"tests" passed' });
		expect(found.class).toBe("after-refusal");
		expect(found.message).toContain('The check this run waited for is in: "tests" passed.');
	});

	test("without a known user language the after-wait finding asks for the user's language", () => {
		const [found] = reportFindings({ reply: ENGLISH_REPLY, user: undefined, blocked: false, waited: '"tests" passed' });
		expect(found.class).toBe("after-refusal");
		expect(found.message).toContain("report now in the user's language");
	});
});

describe("done gate report: the last reply is a report in the user's language", () => {
	test("a Korean prompt and an English reply: refused once, then let through with a warning", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("the user writes in Korean");
		expect(refused?.reason).toContain("Write the final report again in Korean; code, paths and commands stay as they are.");
		expect(rows(fx)[0].findings).toEqual({ "report:language": 1 });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[1].findings).toBeUndefined();
		expect(rows(fx)[1].warnings?.[0]).toContain("report:language");
		expect(s.notices.some(note => note.includes("this run already refused a reply for it"))).toBe(true);
	}, 30_000);

	test("a Korean prompt and a Korean reply are allowed without a notice", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(s.notices).toEqual([]);
	}, 30_000);

	test("an English reply rewritten in Korean after the refusal passes without a warning", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		await s.resume(refused?.reason ?? "");
		await say(s, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(otherNotices(s)).toEqual([]);
	}, 30_000);

	test("the refusal of the gate that comes back as a prompt does not change the recorded language", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		await s.resume(refused?.reason ?? "");
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.some(note => note.includes("report:language"))).toBe(true);
	}, 30_000);

	test("a system notice or a gate message as a prompt does not change the recorded language", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		expect(await s.stop()).toBeUndefined();
		await s.prompt("<system-notice>The background job finished with exit code 0 and all checks passed.</system-notice>");
		await say(s, ENGLISH_REPLY);
		expect((await s.stop())?.decision).toBe("block");
		await s.prompt("done-gate: the stop was refused because the reply is not a report in the user's language.");
		await say(s, ENGLISH_REPLY);
		expect((await s.stop())?.decision).toBe("block");
		expect(rows(fx).map(row => row.findings)).toEqual([undefined, { "report:language": 1 }, { "report:language": 1 }]);
	}, 30_000);

	test("a turn the harness starts after a restart or for a peer message does not set the language of a fresh process", async () => {
		const opener = [
			resumedText({ sessionId: "s", cause: "deployed", reason: "harness 1234567 deployed", at: 0 }, "1234567"),
			resumedText(undefined, "1234567"),
			deliveryText({ msgId: "m", from: { id: "01a1aaaa", name: "lane-g", cwd: "/repo" }, text: "Please rerun the guard tests and tell me what fails.", sentAt: "2026-11-18T00:00:00Z" }),
		];
		for (const prompt of opener) {
			const fx = fixture(undefined);
			const s = session(fx);
			await s.prompt(prompt);
			await say(s, KOREAN_REPLY);
			expect(await s.stop()).toBeUndefined();
		}
	}, 30_000);

	test("the language lasts across runs: a later run whose prompt has no letters is still judged against it", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		expect(await s.stop()).toBeUndefined();
		await s.prompt("1.");
		await say(s, ENGLISH_REPLY);
		expect((await s.stop())?.decision).toBe("block");
	}, 30_000);

	test("an English prompt and an English reply are allowed, and a code-only reply has no language", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("Please fix the constant in src/a.ts");
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(KOREAN_PROMPT);
		await say(s, "```sh\nbun test\n```");
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("the allowance is one refusal per run, not per session", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect(await stops(s, 2)).toEqual(["block", "allowed"]);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect(await stops(s, 2)).toEqual(["block", "allowed"]);
	}, 30_000);

	test("/gate-ok lets the wrong-language reply through, logged with the finding named", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		await s.command("gate-ok", "the user reads English here");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "user-waived" });
		expect(rows(fx)[0].findings).toEqual({ "report:language": 1 });
	}, 30_000);

	test("a worker's prompt does not set the session's language", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.as("worker").prompt(KOREAN_PROMPT);
		await s.prompt("Please fix the constant");
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);
});

describe("done gate report: the last message after a refusal", () => {
	test("a run refused for a failing check is allowed on the next stop once the check passes, whatever the reply says", async () => {
		const fx = fixture({ checks: [] });
		const s = await refusedForCheck(fx, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.findings)).toEqual([{ "checks:failed": 1 }, undefined]);
		expect(rows(fx)[1].outcome).toEqual({ [fx.root]: "fixed" });
		expect(otherNotices(s)).toEqual([]);
	}, 30_000);

	test("an English tail written while a check was still running is not refused until the check is in, then the report is asked for in Korean", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		commitGate(fx, { checks: [{ name: "slow", command: `${waitForFile(release)}`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await say(s, KOREAN_REPORT);
		const waiting = await s.stop();
		expect(waiting?.reason).toContain("still running");
		expect(waiting?.reason).not.toContain("Write the final report");
		expect(waiting?.reason).toContain("End this turn with one short line, not a report");
		await s.resume(waiting?.reason ?? "");
		await say(s, "The check is still running, so I am stopping again to collect its result.");
		releaseCheck(release);
		const asked = await s.stop();
		expect(asked?.decision).toBe("block");
		expect(asked?.reason).toContain("Write the final report again in Korean");
		await s.resume(asked?.reason ?? "");
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(otherNotices(s)).toHaveLength(1);
		expect(otherNotices(s)[0]).toContain('waiting for check "slow" to finish; this session goes on by itself');
	}, 30_000);

	test("while the check still fails the report is not asked for", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await say(s, KOREAN_REPLY);
		const first = await s.stop();
		const second = await s.stop();
		expect(first?.reason).toContain('check "check" failed');
		expect(second?.reason).not.toContain("Write the final report now");
		expect(rows(fx)[1].findings).toEqual({ "checks:failed": 1 });
	}, 30_000);

	test("a first stop that is clean is not refused for a report", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("a refusal for the reply itself does not ask for the report again once the reply is fixed", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		await s.resume(refused?.reason ?? "");
		await say(s, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.findings)).toEqual([{ "report:language": 1 }, undefined]);
	}, 30_000);

	test("/gate-ok after the refusal for a failing check lets the stop through", async () => {
		const fx = fixture({ checks: [] });
		const s = await refusedForCheck(fx, KOREAN_REPLY);
		await s.command("gate-ok", "the user wants no report");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[1].outcome).toEqual({ [fx.root]: "user-waived" });
	}, 30_000);

	test("without a known language the report asked for after a wait is in the user's language", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		commitGate(fx, { checks: [{ name: "slow", command: waitForFile(release), paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await say(s, ENGLISH_REPLY);
		const waiting = await s.stop();
		expect(waiting?.reason).toContain("still running");
		await s.resume(waiting?.reason ?? "");
		releaseCheck(release);
		expect((await s.stop())?.reason).toContain("Write the final report now in the user's language");
	}, 30_000);

	test("a note written to wait for a check is refused for the report once the check is in, even after the run spent its report refusal", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		const file = join(fx.root, "src/a.ts");
		commitGate(fx, { checks: [{ name: "slow", command: `case "$(cat "${file}")" in *2*) exit 1;; *3*) exit 0;; *) ${waitForFile(release)};; esac`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await s.call("edit", { path: file });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		await say(s, KOREAN_REPLY);
		const failed = await s.stop();
		expect(failed?.reason).toContain('check "slow" failed');
		await s.resume(failed?.reason ?? "");
		await s.call("edit", { path: file });
		edit(fx, "src/a.ts", "export const a = 3;\n");
		await say(s, ENGLISH_REPLY);
		const asked = await s.stop();
		expect(asked?.reason).toContain("Write the final report again in Korean");
		await s.resume(asked?.reason ?? "");
		await s.call("edit", { path: file });
		edit(fx, "src/a.ts", "export const a = 4;\n");
		await say(s, KOREAN_REPORT);
		const waiting = await s.stop();
		expect(waiting?.reason).toContain("still running");
		await s.resume(waiting?.reason ?? "");
		await say(s, "검사가 아직 돌고 있어서 결과를 받으려고 한 번 더 종료합니다.");
		releaseCheck(release);
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(again?.reason).toContain("Write the final report now in Korean");
		expect(again?.reason).toContain('The check this run waited for is in: "slow" passed.');
		await s.resume(again?.reason ?? "");
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);
});

describe("done gate report: an explicit report language decides", () => {
	const BRIEF = "Finish the open guard items, commit and push them. Final report to the owner in Korean.";

	test("promptScriptOf takes the language a prompt asks the report in, not a translation target", () => {
		expect(promptScriptOf(BRIEF)).toBe("hangul");
		expect(promptScriptOf("Please reply in English when you are done, the logs are below")).toBe("latin");
		expect(promptScriptOf("다 끝나면 영어로 보고해 주세요")).toBe("latin");
		expect(promptScriptOf("이 문장을 영어로 번역해 주세요")).toBe("hangul");
		expect(promptScriptOf("Translate this sentence into Korean for the release notes")).toBe("latin");
	});

	test("an English brief that asks for a Korean report allows a Korean report and refuses an English one", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(BRIEF);
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(BRIEF);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("written in English, but the user writes in Korean");
	}, 30_000);

	test("promptScriptOf finds an explicit report language in other phrasings", () => {
		expect(promptScriptOf("Write the summary in Korean.")).toBe("hangul");
		expect(promptScriptOf("Final summary: Korean please.")).toBe("hangul");
		expect(promptScriptOf("In Korean, report what you found.")).toBe("hangul");
		expect(promptScriptOf("Explain the failure in Japanese, with the log lines quoted")).toBe("kana");
	});

	test("an explicit report language lasts across a later English steer", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(BRIEF);
		await s.prompt("Also look at the guard hook tests while you are at it, they were flaky yesterday.");
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("a long English prompt after Korean ones does not switch the language a Korean user is answered in", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await s.prompt("Here is the failing output from the build, please look at the guard hook first.");
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect((await s.stop())?.reason).toContain("the user writes in Korean");
	}, 30_000);

	test("an explicit request for English replaces an earlier Korean one", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("상수를 고치고 한국어로 보고해 주세요");
		await s.prompt("From now on reply in English, the reviewers read these reports.");
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("a language named for something else in a prompt is not an ask for the report language", () => {
		expect(promptScriptOf("Write a test in English for the parser.")).toBe("latin");
		expect(promptScriptOf("Explain why the final answer in Russian roulette is 1/6.")).toBe("latin");
	});

	test("an English user who quotes one Korean word is still answered in English in the next run", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt('Rename the button labelled "저장" to Save and update the tests for it.');
		await say(s, ENGLISH_REPLY);
		await s.stop();
		await s.prompt("Now run the whole suite again and tell me what still fails.");
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);
});

describe("askedScriptOf: a negated language is not an ask for it", () => {
	test("Korean and English refusals of a language resolve to nothing", () => {
		expect(askedScriptOf("영어로 보고하지 마")).toBeUndefined();
		expect(askedScriptOf("영어로 답하지 말고 한국어로 말해")).toBeUndefined();
		expect(askedScriptOf("한국어로 보고하지 않아도 돼")).toBeUndefined();
		expect(askedScriptOf("Don't answer in English.")).toBeUndefined();
		expect(askedScriptOf("Please do not reply in English, the owner reads Korean.")).toBeUndefined();
		expect(askedScriptOf("Never report in Korean.")).toBeUndefined();
	});

	test("a plain ask still resolves, also after a negated clause", () => {
		expect(askedScriptOf("영어로 보고해 주세요")).toBe("latin");
		expect(askedScriptOf("Don't summarize the logs, reply in Korean.")).toBe("hangul");
		expect(askedScriptOf("Do not touch the tests. Reply in English.")).toBe("latin");
	});
});

describe("done gate report: replyLanguage in machine-rules.json pins the reply language", () => {
	const ENGLISH_PROMPT = "Please fix the failing test in the parser module and report back.";

	function pin(rules: string): void {
		const dir = join(process.env.HARNESS_AGENT_HOME ?? "", "harness");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "machine-rules.json"), rules);
	}

	afterEach(() => rmSync(join(process.env.HARNESS_AGENT_HOME ?? "", "harness", "machine-rules.json"), { force: true }));

	test("pinned to ko an English prompt and a Korean reply pass", async () => {
		pin('{"replyLanguage":"ko"}');
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(ENGLISH_PROMPT);
		await say(s, KOREAN_REPLY);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
	}, 30_000);

	test("pinned to ko an English reply is refused as report:language, whatever the prompt asked", async () => {
		pin('{"replyLanguage":"ko"}');
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(`${ENGLISH_PROMPT} Reply in English.`);
		await say(s, ENGLISH_REPLY);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("the user writes in Korean");
		expect(rows(fx)[0].findings).toEqual({ "report:language": 1 });
	}, 30_000);

	test("pinned to en a Korean prompt is answered in English", async () => {
		pin('{"replyLanguage":"en"}');
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);

	test("an invalid pin leaves the prompt to decide", async () => {
		pin('{"replyLanguage":"fr"}');
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt(ENGLISH_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);
});

describe("done gate report: the user sees every refusal", () => {
	test("each refused stop tells the user once what it was refused for and how many refusals the run has had", async () => {
		const fx = fixture({ checks: [] });
		const s = await refusedForCheck(fx, KOREAN_REPLY);
		expect(s.notices.filter(note => note.startsWith("done-gate: refused"))).toEqual(['done-gate: refused (checks:failed); refusal 1 of this run; the agent goes on to fix it.']);
		await s.prompt(KOREAN_PROMPT);
		await say(s, ENGLISH_REPLY);
		expect((await s.stop())?.decision).toBe("block");
		expect(s.notices.filter(note => note.startsWith("done-gate: refused"))).toHaveLength(2);
	}, 30_000);
});
