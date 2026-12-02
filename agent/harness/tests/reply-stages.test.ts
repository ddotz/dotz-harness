import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askFindings, askRefusal, askWarning } from "../gate/ask.ts";
import { leftoverFindings, leftoverRefusal, leftoverWarning } from "../gate/leftover.ts";

const savedHome = process.env.HARNESS_AGENT_HOME;
const englishHome = mkdtempSync(join(tmpdir(), "reply-stage-home-"));
beforeAll(() => {
	process.env.HARNESS_AGENT_HOME = englishHome;
});
afterAll(() => {
	if (savedHome === undefined) delete process.env.HARNESS_AGENT_HOME;
	else process.env.HARNESS_AGENT_HOME = savedHome;
	rmSync(englishHome, { recursive: true, force: true });
});

const PUSH_LINE = "브랜치 `feature-x`를 push하고 PR을 열지 정해 주세요.";
const REAL_LINE = "- `~/`, `$HOME/`, 공백이 든 경로는 기준 복사본 쪽으로 바뀌지 않습니다.";
const REAL_REPORT = `고쳤습니다.\n아직 남은 것:\n${REAL_LINE}`;
const lines = (reply: string): number[] => askFindings(reply).map(found => found.line ?? 0);
const leftoverLines = (reply: string): number[] => leftoverFindings(reply).map(found => found.line ?? 0);

describe("done gate reply stages: nothing is found in an absent reply, an empty one or a protocol answer", () => {
	test("neither the ask nor the leftover stage finds anything", () => {
		for (const find of [askFindings, leftoverFindings]) for (const reply of [undefined, "", "ok", " - ", "-", "[later]"]) expect(find(reply)).toEqual([]);
	});
});

describe("done gate ask stage: a question for the user goes through the ask tool, not the reply", () => {
	test("the two sentences that slipped through are findings", () => {
		expect(askFindings(`보고입니다.\n${PUSH_LINE}`)).toEqual([{ stage: "ask", class: "question", message: `reply line 2: ${PUSH_LINE}`, line: 2, text: PUSH_LINE }]);
		expect(lines("push와 PR 여부만 정해 주시면 됩니다.")).toEqual([1]);
	});

	test("Korean request and question endings, English asks and a trailing question mark are findings", () => {
		for (const line of ["방향을 골라주세요", "어느 쪽으로 선택해 주십시오.", "결정해 주세요", "알려 주시면 반영합니다.", "지금 push할까요?", "이대로 진행해도 괜찮을까요", "어떻게 하시겠어요?", "바로 배포하실래요?", "PR을 열어 드릴까요?", "원하시나요", "이렇게 되나요？", "그대로 둘까요? (추천: 예)", "Should I push the branch?", "shall I continue", "Do you want the PR too", "Would you like me to merge it", "Let me know if that works.", "Let me know which one you prefer.", "which option do you want", "Is this fine (yes/no)?", "ready?:"]) expect(lines(line)).toEqual([1]);
	});

	test("a final report with no question, bullets and a statement are not findings", () => {
		expect(askFindings("변경을 끝냈습니다.\n- 테스트 12개 통과\n- 커밋 abc123\n\n이상입니다.")).toEqual([]);
		expect(askFindings("The branch is pushed and the PR is open.")).toEqual([]);
	});

	test("a fenced block, an indented line, inline code and a quote are not looked into", () => {
		expect(askFindings("보고\n```ts\nconst a = x ? 1 : 2; // why?\nshould I push?\n```\n끝")).toEqual([]);
		expect(askFindings("~~~\n정해 주세요\n~~~")).toEqual([]);
		expect(askFindings("    value = flag ?\n\tshould I stop?")).toEqual([]);
		expect(askFindings("`should I push?`는 문구입니다.\n`정해 주세요` 라는 입력을 처리했습니다.")).toEqual([]);
		expect(askFindings("> 정해 주세요\n> Should I push the branch?")).toEqual([]);
		expect(lines("보고\n```\nx?\n```\n정해 주세요")).toEqual([5]);
	});

	test("a question that explains instead of asking is not a finding", () => {
		expect(askFindings("왜 이렇게 됐을까요?")).toEqual([]);
		expect(askFindings("원인은 캐시입니다. 왜 이렇게 됐을까요?")).toEqual([]);
		expect(askFindings("- 왜 실패했나요?")).toEqual([]);
		expect(askFindings("Why did it fail?")).toEqual([]);
		expect(askFindings("How come the cache was stale?")).toEqual([]);
		expect(lines("왜 이렇게 됐을까요? 정해 주세요")).toEqual([1]);
	});

	test("quoted text is cited, not asked, and a rhetorical self-question after a connector explains", () => {
		for (const reply of ["- 리뷰어: \"왜 null인가요?\"", "안내 문구는 \"자세히 알려 주세요\"입니다.", "문구는 \u201C정해 주세요\u201D입니다.", "the text is 'should I push?' verbatim", "그러면 왜 실패했을까?", "그럼 왜 실패했나요?", "Report. 그렇다면 왜 실패했을까?"]) expect(askFindings(reply)).toEqual([]);
		expect(lines("\"정해 주세요\"라고 했습니다. 정해 주세요")).toEqual([1]);
		expect(lines("don't stop, isn't it ok? should I push")).toEqual([1]);
		expect(lines("그러면 이렇게 할까요?")).toEqual([1]);
	});

	test("the text of a finding is cut to 100 characters", () => {
		const [found] = askFindings(`${"가".repeat(150)}를 정해 주세요`);
		expect(found.text).toBe(`${"가".repeat(100)}...`);
		expect(found.message).toBe(`reply line 1: ${"가".repeat(100)}...`);
	});

	test("the refusal names the ask tool, lists up to 5 lines and counts the rest; the warning names the first", () => {
		const found = askFindings(Array.from({ length: 7 }, (_, at) => `질문 ${at}을 정해 주세요`).join("\n"));
		const refusal = askRefusal(found);
		expect(refusal).toContain("`ask` tool as a form");
		expect(refusal).toContain("recommended option preselected");
		expect(refusal).toContain("final report again without the question");
		expect(refusal).toContain("reply line 5: 질문 4을 정해 주세요");
		expect(refusal).not.toContain("reply line 6");
		expect(refusal).toContain("... and 2 more");
		expect(askRefusal(found.slice(0, 5))).not.toContain("more");
		expect(askWarning(found.slice(0, 1))).toContain("starting at reply line 1: 질문 0을 정해 주세요; this run already refused a reply for it");
		expect(askWarning(found)).toContain("(6 more lines);");
		expect(askWarning(found.slice(0, 2))).toContain("(1 more line);");
	});
});

describe("done gate leftover stage: a known defect is fixed in the run, not listed as remaining", () => {
	test("the real report that listed an unfixed defect is a finding", () => {
		expect(leftoverFindings(REAL_REPORT)).toEqual([{ stage: "leftover", class: "unfixed", message: `reply line 3: ${REAL_LINE}`, line: 3, text: REAL_LINE }]);
	});

	test("every introducing phrase followed by a bullet is a finding", () => {
		for (const head of ["남은 것:", "남은 일", "남은 문제들:", "아직 남은 부분", "후속 작업:", "다음에 할 일:", "나중에 할 것:", "Remaining:", "Remaining work", "Follow-up:", "Left for later:", "Not yet done:", "TODO:"]) expect(leftoverLines(`끝.\n${head}\n- 항목`)).toEqual([3]);
	});

	test("every bullet under the introducing line is a finding, numbered ones and a blank line before them included", () => {
		expect(leftoverLines("보고\n남은 일:\n- 하나\n- 둘\n* 셋\n1. 넷\n\n끝")).toEqual([3, 4, 5, 6]);
		expect(leftoverLines("남은 일:\n\n- 하나")).toEqual([3]);
	});

	test("a bullet that contains the phrase is a finding without an introducing line, and one ending in a colon introduces the bullets after it", () => {
		expect(leftoverLines("보고\n- 후속 작업으로 경로 처리가 남았습니다.\n- 테스트 통과")).toEqual([2]);
		expect(leftoverLines("- Remaining: path handling\n- tests pass")).toEqual([1]);
		expect(leftoverLines("- 남은 것:\n  - 하나\n  - 둘\n끝")).toEqual([1, 2, 3]);
	});

	test("an introducing line without a bullet after it is not a finding", () => {
		expect(leftoverFindings("남은 것은 없습니다.\n끝")).toEqual([]);
		expect(leftoverFindings("Remaining checks all passed.\n\nDone.")).toEqual([]);
		expect(leftoverFindings("남은 일:")).toEqual([]);
	});

	test("a bullet that names a blocker the agent cannot remove is exempt, and only that bullet", () => {
		expect(leftoverFindings("아직 남은 것:\n- 푸시는 오너 승인 필요")).toEqual([]);
		expect(leftoverLines("남은 것:\n- 푸시는 오너 승인 필요\n- 경로 처리\n- 배포는 권한이 없어 막힘\n- 문서 정리")).toEqual([3, 5]);
		for (const blocker of ["- 배포 (차단됨)", "- 푸시: 승인 필요", "- 정책은 오너 결정 대기", "- needs the owner to pick", "- blocked by the vendor API", "- cannot reach the host"]) expect(leftoverFindings(`Remaining:\n${blocker}`)).toEqual([]);
	});

	test("a line that says nothing is left or that the items were fixed introduces nothing, and a mention of 권한 or 차단 alone is no blocker", () => {
		for (const reply of ["남은 것 없음.\n- 테스트 12개 통과", "Nothing remaining.\n- tests pass", "Fixed the remaining two failures:\n- a\n- b", "- 남은 문제 2건을 고쳤습니다", "나중에 보니 원인은 둘이었습니다:\n- a\n- b"]) expect(leftoverFindings(reply)).toEqual([]);
		expect(leftoverLines("남은 것:\n- 권한 검사가 빠진 부분\n- 차단 규칙 추가")).toEqual([2, 3]);
	});

	test("a nothing-left line in the polite or colon form, and a done verb of passing, introduce nothing", () => {
		for (const reply of ["- 남은 일: 없어요. 테스트가 통과했어요.\n- 하나", "남은 일: 없음\n- 하나", "남은 일: 없어요\n- 하나", "남은 것은 없어요\n- 하나", "- 남은 문제: 테스트 통과, 검증 완료\n- 하나", "Remaining checks passed.\n- a", "Remaining items verified:\n- a"]) expect(leftoverFindings(reply)).toEqual([]);
		expect(leftoverLines("남은 일: 통과하지 못한 테스트\n- 하나")).toEqual([2]);
		expect(leftoverLines("남은 일: 완료되지 않음\n- 하나")).toEqual([2]);
	});

	test("a line that quotes a phrase as evidence is not a leftover, while a phrase outside the quote still is", () => {
		expect(leftoverFindings("- 게이트가 \"남은 일: 없어요\" 예시 줄을 거절했습니다.")).toEqual([]);
		expect(leftoverFindings("- 게이트가 \u201C남은 것:\u201D 줄을 거절했습니다.\n- 하나")).toEqual([]);
		expect(leftoverFindings("- 게이트가 `남은 일: 없어요` 예시 줄을 거절했습니다.")).toEqual([]);
		expect(leftoverLines("남은 일 \"foo\":\n- 하나")).toEqual([2]);
	});

	test("a prose line with a follow-up phrase and no bullet is not a finding, as the introducing-line row already says", () => {
		expect(leftoverFindings("후속 작업으로 state.ts 잠금을 추가하면 좋겠습니다.")).toEqual([]);
		expect(leftoverLines("후속 작업으로 state.ts 잠금을 추가하면 좋겠습니다.\n- 하나")).toEqual([2]);
	});

	test("a report without leftovers passes", () => {
		expect(leftoverFindings("변경을 끝냈습니다.\n- 테스트 12개 통과\n- 커밋 abc123\n\n이상입니다.")).toEqual([]);
		expect(leftoverFindings("The branch is pushed.\n- all checks pass")).toEqual([]);
		expect(leftoverFindings("todo 도구로 목록을 관리했습니다.\n- 완료")).toEqual([]);
	});

	test("a fenced block, an indented line, inline code and a quote are not looked into", () => {
		expect(leftoverFindings("보고\n```\n남은 것:\n- 하나\n```\n끝")).toEqual([]);
		expect(leftoverFindings("    남은 것:\n    - 하나")).toEqual([]);
		expect(leftoverFindings("`남은 것:`은 문구입니다.\n- 하나")).toEqual([]);
		expect(leftoverFindings("- `Remaining` 필드를 추가했습니다.")).toEqual([]);
		expect(leftoverFindings("> 남은 것:\n> - 하나")).toEqual([]);
		expect(leftoverLines("```\nx\n```\n남은 것:\n- 하나")).toEqual([5]);
	});

	test("the refusal tells the agent to fix each item now, keeping one only with its blocker named, lists up to 5 lines and counts the rest", () => {
		const found = leftoverFindings(`남은 일:\n${Array.from({ length: 7 }, (_, at) => `- 항목 ${at}`).join("\n")}`);
		const reason = leftoverRefusal(found);
		expect(reason).toContain("Fix each listed item now in this run");
		expect(reason).toContain("name that blocker in the item's own line");
		expect(reason).toContain("reply line 2: - 항목 0");
		expect(reason).toContain("reply line 6: - 항목 4");
		expect(reason).not.toContain("항목 5");
		expect(reason).toContain("... and 2 more");
	});

	test("the warning names the first line and how many others there are", () => {
		const found = leftoverFindings("남은 일:\n- 하나\n- 둘\n- 셋");
		expect(leftoverWarning(found)).toContain("reply line 2: - 하나 (2 more lines)");
		expect(leftoverWarning(found.slice(0, 2))).toContain("(1 more line)");
		expect(leftoverWarning(found.slice(0, 1))).not.toContain("more line");
	});
});
