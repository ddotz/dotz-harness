import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";

const checker = join(import.meta.dir, "../../skills/ulw/scripts/check-plan.ts");
const playbook = join(import.meta.dir, "../../skills/ulw/playbooks/multi-phase-plan.md");
const rule =
	"Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.";

const lane = (n: number) => `- [ ] Lane ${n}. ${n === 1 ? "Regression lane against trunk. " : ""}Open the page. Save \`/tmp/demo/lane-${n}.png\`. Pass when the page shows the total.`;

const validPlan = `# Demo

## How to read this
One box is one unit of work and names the evidence. Check a box only when its evidence exists. The program runs \`skill://ulw/playbooks/autopilot-stack.md\`.
${rule}

## Program checklist
### Arm the program
Enter omp loop mode with the tick prompt. Post a status message only on a tracked change.
### Spawn owners
### PR mechanics
### Verdict and merge
### Boot recipe
Read \`skill://ulw/playbooks/opening-a-pr.md\`.

## Build the thing (PR 1)
**Depends on.** None.
**Files.**
- [ ] Edit \`src/a.ts\`.
**Build.**
- [ ] Do the thing.
**You see.**
- [ ] Do the thing.
**Verify, unit.** ${rule}
- [ ] Check the thing.
**Verify, live.** ${rule} 3 lanes on \`verify-demo\` at the PR head
${[1, 2, 3].map(lane).join("\n")}
**Verify, perf.** ${rule}
- [ ] Metric. Recorded.
- [ ] Probe. Recorded.
- [ ] Baseline. Recorded.
- [ ] Rule. Recorded.
**Review gate.** None. PR 1 is not review-gated.
**Merge.**
- [ ] Merge when approved.

## Close the program
Close.

## Appendix A. Prototype evidence
Recorded.
`;

const swap = (from: string, to: string, text = validPlan) => {
	if (!text.includes(from)) throw new Error(`fixture lacks ${from}`);
	return text.replace(from, to);
};

const runText = (text: string, expectedExit: number) => {
	const directory = mkdtempSync(join(tmpdir(), "check-plan-test-"));
	const file = join(directory, "plan.md");
	writeFileSync(file, text);
	try {
		const result = spawnSync(process.execPath, [checker, file], { encoding: "utf8" });
		expect(result.status).toBe(expectedExit);
		return result;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

const runPlan = (example: string, expectedExit: number) => runText(validPlan + example, expectedExit);

const rejects = (text: string, message: string) => {
	expect(runText(text, 1).stderr).toContain(message);
};

test("accepts the valid fixture and reports per-PR box counts", () => {
	const result = runText(validPlan, 0);
	expect(result.stdout).toContain("Build the thing (PR 1)");
	expect(result.stdout).toContain("1 PR sections, 0 problems");
});

test("accepts the skeleton in the playbook once the app is filled in", () => {
	const source = readFileSync(playbook, "utf8");
	const skeleton = source.split("````markdown\n")[1].split("\n````")[0];
	runText(skeleton.replaceAll("<app>", "demo"), 0);
	rejects(skeleton, "Verify, live lacks");
});

const skeleton = () => readFileSync(playbook, "utf8").split("````markdown\n")[1].split("\n````")[0].replaceAll("<app>", "demo");
const afterLane3 = /(- \[ \] Lane 3\.[^\n]*\n)/;

test("treats a nested box as a sub-step, not a lane or top-level box", () => {
	const base = skeleton();
	const nested = base.replace(afterLane3, "$1  - [ ] Wait for the page to settle.\n");
	expect(nested).not.toBe(base);
	expect(runText(nested, 0).stdout).toBe(runText(base, 0).stdout);
});

test("treats a fence indented under a nested list item as a fence", () => {
	const fenced = skeleton().replace(
		afterLane3,
		"$1\n  - [ ] Write the config.\n\n      ```yaml\n      port: 8080\n      ```\n",
	);
	const result = runText(fenced, 0);
	expect(result.stdout).toContain("0 problems");
	runText(fenced.replace("port: 8080", "port: 8080 \u2014 bad: dash\n      ## Example only"), 0);
});

test("counts an uppercase X as a checked box", () => {
	runText(skeleton().replace("- [ ] Lane 2.", "- [X] Lane 2."), 0);
});

test("accepts any lane count that matches the lane boxes", () => {
	const one = swap("3 lanes on", "1 lane on", swap(lane(2) + "\n" + lane(3), "", validPlan));
	runText(one, 0);
	const five = swap("3 lanes on", "5 lanes on", swap(lane(3), [3, 4, 5].map(lane).join("\n")));
	runText(five, 0);
});

test("accepts ordinary, indented, and longer closing fences", () => {
	for (const indent of ["", " ", "  ", "   "])
		runPlan(`${indent}\`\`\`markdown\n## Example only\n${indent}\`\`\`\n`, 0);
	runPlan("```markdown\n## Example only\n````\n", 0);
});

test("accepts nested backticks and tilde info strings", () => {
	runPlan("````markdown\n```markdown\n## Example only\n```\n````\n", 0);
	runPlan("~~~markdown `info`\n## Example only\n ~~~\n", 0);
});

test("keeps mismatched, shorter, and suffixed closers inside the fence", () => {
	runPlan("````markdown\n~~~\n## Example only\n````\n", 0);
	runPlan("````markdown\n```\n## Example only\n````\n", 0);
	runPlan("````markdown\n``` info\n## Example only\n````\n", 0);
});

test("rejects headings and prose outside a proper close", () => {
	for (const suffix of ["  ", "\t"]) {
		const heading = runPlan(`\`\`\`markdown\n## Example only\n\`\`\`${suffix}\n## Example only\n`, 1);
		expect(heading.stderr).toContain('"## Example only" after Close the program is not an appendix');
	}

	const prose = runPlan("```markdown\nThis prose has a mid-sentence colon: inside code\n```\nThis prose has a mid-sentence colon: bad.\n", 1);
	expect(prose.stderr).toContain("mid-sentence colon");
});

test("rejects backtick info strings containing a backtick", () => {
	const result = runPlan("```markdown `invalid`\n## Example only\n```\n", 1);
	expect(result.stderr).toContain('"## Example only" after Close the program is not an appendix');
});

test("ignores prose punctuation inside matching multi-backtick code spans", () => {
	for (const count of [2, 3, 4]) {
		const delimiter = "`".repeat(count);
		runPlan(`Use ${delimiter}echo \`x\`: \u201cquoted\u201d \u2014 example${delimiter}.\n`, 0);
	}
});

test("checks prose following a multi-backtick span and unmatched delimiters", () => {
	const outside = runPlan("Use ``echo `x`: y``. Bad: prose.\n", 1);
	expect(outside.stderr).toContain("mid-sentence colon");
	const unmatched = runPlan("Use ``unclosed: bad` here.\n", 1);
	expect(unmatched.stderr).toContain("mid-sentence colon");
});

test("rejects a long dash and a curly quote in prose", () => {
	rejects(validPlan + "A long \u2014 dash.\n", "long dash");
	rejects(validPlan + "A \u201ccurly\u201d quote.\n", "curly quote");
});

test("rejects a missing usage argument with exit 2", () => {
	const result = spawnSync(process.execPath, [checker], { encoding: "utf8" });
	expect(result.status).toBe(2);
	expect(result.stderr).toContain("Usage: bun check-plan.ts");
});

test("rejects a plan without a title, how-to-read section, or long intro", () => {
	rejects(swap("# Demo\n", ""), "no H1 title");
	rejects(swap("## How to read this", "## Reading"), 'no "## How to read this" section');
	rejects(swap("# Demo\n", `# Demo\n${Array.from({ length: 10 }, (_, i) => `Line ${i}.`).join("\n")}\n`), "under ten required");
});

test("rejects How to read this without its markers", () => {
	for (const marker of ["One box is one unit of work", "names the evidence", "Check a box only when its evidence exists", "skill://ulw/playbooks/", rule]) {
		rejects(swap(marker, "removed"), `How to read this lacks "${marker}"`);
	}
});

test("rejects a Program checklist with a missing or misordered heading or marker", () => {
	rejects(swap("### Spawn owners\n", ""), 'lacks "### Spawn owners" in order');
	rejects(swap("### Spawn owners\n### PR mechanics\n", "### PR mechanics\n### Spawn owners\n"), "in order");
	rejects(swap("omp loop mode", "a timer"), 'Program checklist lacks "loop mode"');
	rejects(swap("status message", "note"), 'Program checklist lacks "status message"');
	rejects(swap("skill://ulw/playbooks/opening-a-pr.md", "elsewhere"), 'Program checklist lacks "skill://ulw/playbooks/"');
	rejects(swap("## Program checklist\n", ""), 'no "## Program checklist" section');
});

test("rejects a plan with no close section or no PR section", () => {
	rejects(swap("## Close the program\nClose.\n", ""), 'no "## Close the program" section');
	const noPr = validPlan.slice(0, validPlan.indexOf("## Build the thing")) + validPlan.slice(validPlan.indexOf("## Close the program"));
	rejects(noPr, "no PR sections between Program checklist and Close the program");
});

test("rejects PR sub-blocks that are missing, extra, or out of order", () => {
	rejects(swap("**You see.**\n- [ ] Do the thing.\n", ""), "sub-blocks are");
	rejects(swap("**Files.**\n- [ ] Edit `src/a.ts`.\n**Build.**", "**Build.**\n- [ ] Edit `src/a.ts`.\n**Files.**"), "sub-blocks are");
});

test("rejects empty Depends on and empty box blocks", () => {
	rejects(swap("**Depends on.** None.", "**Depends on.**"), "Depends on names nothing");
	rejects(swap("**Files.**\n- [ ] Edit `src/a.ts`.", "**Files.**"), "Files. has no box");
	rejects(swap("**Merge.**\n- [ ] Merge when approved.", "**Merge.**"), "Merge. has no box");
});

test("rejects verify blocks that do not open with the rule", () => {
	rejects(swap(`**Verify, unit.** ${rule}`, "**Verify, unit.** Tests pass."), "Verify, unit. does not open with the rule");
	rejects(swap(`**Verify, perf.** ${rule}`, "**Verify, perf.**"), "Verify, perf. does not open with the rule");
});

test("rejects a live header with an unfilled app, a wrong model, or a missing count", () => {
	rejects(swap("`verify-demo`", "`verify-<app>`"), "Verify, live lacks");
	rejects(swap("3 lanes on `verify-demo` at the PR head", "Ten lanes on `example-model` at the PR head"), "Verify, live lacks");
	rejects(swap("3 lanes on `verify-demo` at the PR head", "3 lanes at the PR head"), "Verify, live lacks");
});

test("rejects a lane count that does not match the lane boxes", () => {
	rejects(swap("3 lanes on", "4 lanes on"), "lanes are [1,2,3], expected 1 to 4 in order");
	rejects(swap("3 lanes on", "2 lanes on"), "lanes are [1,2,3], expected 1 to 2 in order");
	rejects(swap(lane(2), lane(3), swap(lane(3), lane(2))), "expected 1 to 3 in order");
	rejects(swap("3 lanes on", "0 lanes on"), "lane count is 0");
});

test("rejects lanes with no artifact, no pass predicate, or a non-lane box", () => {
	rejects(swap(" Save `/tmp/demo/lane-2.png`.", ""), "lane 2 names no artifact path");
	rejects(swap(" Pass when the page shows the total.", "", swap(lane(2), lane(2).replace(" Pass when the page shows the total.", ""))), "lane 2 has no pass predicate");
	rejects(swap(lane(3), "- [ ] Check the page."), "live box is not a lane");
});

test("rejects lane 1 that is not the regression lane", () => {
	rejects(swap("Regression lane against trunk. ", ""), 'lane 1 is not the "Regression lane against trunk."');
});

test("rejects perf boxes that are missing or out of order", () => {
	rejects(swap("- [ ] Baseline. Recorded.\n", ""), "perf boxes are [Metric., Probe., Rule.]");
	rejects(swap("- [ ] Metric. Recorded.\n- [ ] Probe. Recorded.", "- [ ] Probe. Recorded.\n- [ ] Metric. Recorded."), "perf boxes are");
});

test("checks the review gate in both forms", () => {
	rejects(swap("**Review gate.** None. PR 1 is not review-gated.", "**Review gate.** None.\n- [ ] Post a video."), "says None but has boxes");
	rejects(swap("**Review gate.** None. PR 1 is not review-gated.", "**Review gate.** The operator reviews."), "Review gate has no box");
	const gated = (body: string) => swap("**Review gate.** None. PR 1 is not review-gated.", `**Review gate.** The operator reviews.\n${body}`);
	runText(gated("- [ ] Post the screenshot and the video. Stop at merge-ready for the operator."), 0);
	rejects(gated("- [ ] Post the video. Wait for the operator."), 'Review gate lacks "screenshot"');
	rejects(gated("- [ ] Post the screenshot. Wait for the operator."), 'Review gate lacks "video"');
	rejects(gated("- [ ] Post the screenshot and the video."), 'Review gate lacks "operator"');
});

test("rejects a non-appendix section after Close the program and a missing prototype appendix", () => {
	rejects(validPlan + "\n## Notes\nText.\n", '"## Notes" after Close the program is not an appendix');
	rejects(swap("## Appendix A. Prototype evidence", "## Appendix A. Risks"), 'no "## Appendix ... Prototype evidence" section');
});
