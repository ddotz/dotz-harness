import { describe, expect, test } from "bun:test";
import { appliesPatch, delegatesWrites, evidenceCall } from "../gate/ran.ts";

const NEVER_TOOLS = ["read", "edit", "task", "wait"];
const ALWAYS_TOOLS = ["eval", "browser", "something_unknown"];

const BASH_ROWS: readonly (readonly [string, boolean])[] = [
	["bun test", true],
	["cd harness && bun run typecheck", true],
	["git status && git diff", false],
	["git apply /tmp/x.patch", false],
	["ls src | wc -l", false],
	["rg foo src | head", false],
	["timeout 30 pytest -q", true],
	["FOO=1 env BAR=2 node script.js", true],
	["find . -name '*.ts' | xargs wc -l", false],
	["find . -name '*.ts' | xargs bun x prettier --check", true],
	["./scripts/run.sh", true],
	["curl -s localhost:3000/health", true],
	['echo "bun test"', false],
	["sed -i '' s/a/b/ f.ts", false],
	["cat <<'EOF'\nbun test\nEOF", false],
	["/usr/bin/git status", false],
	["env", false],
	["xargs", false],
	["sudo ls", false],
	["FOO=1", false],
	["echo $(pytest)", true],
	["echo '$(pytest)'", false],
	["# only a comment", true],
	["", false],
	["if grep -q export src/a.ts; then echo present; fi", false],
	["for f in src/*.ts; do wc -l \"$f\"; done", false],
	["git ls-files | while read -r f; do echo \"$f\"; done", false],
	["case \"$(git branch --show-current)\" in main) echo on main;; esac", false],
	["[[ -f src/a.ts ]] && echo exists", false],
	["{ ls src; cat src/a.ts; }", false],
	["git ls-files | xargs -I {} wc -l {}", false],
	["git ls-files -z | xargs -0 -I {} cat {}", false],
	["git ls-files | xargs -d '\\n' wc -l", false],
	["timeout -s KILL 30 ls", false],
	["sudo -u me ls", false],
	["env -u FOO ls", false],
	["command -v bun", false],
	["command bun test", true],
	["if bun test; then echo ok; fi", true],
	["while ! bun test; do sleep 1; done", true],
	["time bun test", true],
	["git ls-files | xargs -I {} bun test {}", true],
	["timeout -s KILL 30 pytest", true],
	["wc -l <<< \"$(pytest -q)\"", true],
	["grep -c ok <<< $(bun test 2>&1)", true],
	["cat <<EOF\n$(bun test)\nEOF", true],
	["cat <<'EOF'\n$(bun test)\nEOF", false],
	["cat file > \"$(bun test)\"", true],
	["find . -name '*.test.ts' -exec bun test {} +", true],
	["find . -name '*_test.py' -exec python {} \\;", true],
	["find . -name '*.ts' -exec wc -l {} \\;", false],
	["find . -name '*.ts' -execdir env -u X wc -l {} \\;", false],
	["git bisect run bun test", false],
	["git rebase --exec 'bun test' HEAD~2", false],
	["awk 'BEGIN { system(\"bun test\") }'", false],
	[":", false],
	["exit 0", false],
	["patch -p1 < x.patch", false],
];

const APPLY_ROWS: readonly (readonly [string, boolean])[] = [
	["git apply x.patch", true],
	["cd r && git am < m", true],
	["patch -p1 < x", true],
	["timeout 5 git apply x", true],
	["git -C r apply x.patch", true],
	["if git apply --check x; then git apply x; fi", true],
	["echo $(git apply x)", true],
	["git status", false],
	["echo git apply", false],
	["git commit -m apply", false],
	["bun test", false],
	["", false],
];

describe("evidenceCall tools", () => {
	test.each(NEVER_TOOLS)("%s is never evidence", (tool) => {
		expect(evidenceCall(tool, { path: "xd://lsp", command: "bun test" })).toBe(false);
	});

	test.each(ALWAYS_TOOLS)("%s is evidence", (tool) => {
		expect(evidenceCall(tool, {})).toBe(true);
	});

	test.each([
		["xd://lsp", true],
		["xd://lsp/diagnostics", true],
		["xd://debug", true],
		["xd://debug/step", true],
		["src/a.ts", false],
		["xd://report_issue", false],
	])("write to %s is %p", (path, expected) => {
		expect(evidenceCall("write", { path, content: "{}" })).toBe(expected);
	});

	test("write without a string path is not evidence", () => {
		expect(evidenceCall("write", {})).toBe(false);
		expect(evidenceCall("write", null)).toBe(false);
		expect(evidenceCall("write", { path: 3 })).toBe(false);
	});

	test("bash without a string command is evidence", () => {
		expect(evidenceCall("bash", {})).toBe(true);
		expect(evidenceCall("bash", null)).toBe(true);
		expect(evidenceCall("bash", { command: 7 })).toBe(true);
	});
});

describe("evidenceCall bash commands", () => {
	test.each(BASH_ROWS)("%j is %p", (command, expected) => {
		expect(evidenceCall("bash", { command })).toBe(expected);
	});
});

describe("appliesPatch", () => {
	test.each(APPLY_ROWS)("%j is %p", (command, expected) => {
		expect(appliesPatch("bash", { command })).toBe(expected);
	});

	test("a task call applies a patch", () => {
		expect(appliesPatch("task", {})).toBe(true);
	});

	test.each(["edit", "write", "read", "eval", "ast_edit"])("%s does not", (tool) => {
		expect(appliesPatch(tool, { command: "git apply x" })).toBe(false);
	});

	test("bash without a string command does not", () => {
		expect(appliesPatch("bash", {})).toBe(false);
		expect(appliesPatch("bash", null)).toBe(false);
		expect(appliesPatch("bash", { command: 7 })).toBe(false);
	});
});

describe("delegatesWrites", () => {
	test.each([
		[{ tasks: [{ agent: "scout" }, { agent: "explore" }] }, false],
		[{ tasks: [{ agent: "scout" }, { agent: "sonic" }] }, true],
		[{ tasks: [{}] }, true],
		[{ tasks: [] }, false],
		[{}, true],
		[null, true],
	])("a task call %j is %p", (input, expected) => {
		expect(delegatesWrites("task", input)).toBe(expected);
	});

	test("other tools follow appliesPatch", () => {
		expect(delegatesWrites("bash", { command: "git apply a.patch" })).toBe(true);
		expect(delegatesWrites("bash", { command: "git status" })).toBe(false);
		expect(delegatesWrites("edit", { tasks: [{}] })).toBe(false);
	});
});
