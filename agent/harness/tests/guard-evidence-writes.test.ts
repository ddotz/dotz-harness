import { describe, expect, test } from "bun:test";
import { evidenceWriteProblem } from "../guard/evidence-writes.ts";

const M = ".omp/verify/runs/r1/feat/manifest.json";

const MUST_BLOCK_BASH = [
	`echo '{}' > ${M}`,
	`echo '{}' >> ${M}`,
	`echo '{}' >| ${M}`,
	`cat x &> ${M}`,
	`echo '{}' > /repo/${M}`,
	`echo '{}' > ./${M}`,
	`echo '{}' > "${M}"`,
	"echo '{}' > .omp/verify/runs/manifest.json",
	"echo '{}' > .omp/verify/runs/a/b/c/manifest.json",
	"echo '{}' > .omp/verify/runs/*/manifest.json",
	"echo '{}' > foo/../.omp/verify/runs/r1/manifest.json",
	`echo '{}' | tee ${M}`,
	`echo '{}' | tee -a ${M}`,
	`cp /tmp/m.json ${M}`,
	`mv /tmp/m.json ${M}`,
	`cp -f /tmp/m.json ${M}`,
	`cp -t .omp/verify/runs/r1/feat /tmp/manifest.json`,
	`install /tmp/m.json ${M}`,
	`dd if=/tmp/m.json of=${M}`,
	`sed -i 's/a/b/' ${M}`,
	`truncate -s 0 ${M}`,
	"bun ~/.omp/agent/harness/gate/evidence.ts manifest --repo . --feature f --run .omp/verify/runs/r1",
	"bun run /Users/x/.omp/agent/harness/gate/evidence.ts manifest --repo .",
	"node evidence.ts manifest",
	"echo evidence.ts manifest",
	"./evidence.ts manifest",
	"cd repo && bun gate/evidence.ts manifest --repo .",
	"ls; bun gate/evidence.ts manifest",
	"sudo env X=1 bun gate/evidence.ts manifest",
	"echo ok && (bun gate/evidence.ts manifest)",
	"sh -c 'bun gate/evidence.ts manifest --repo .'",
	`bash -c "echo '{}' > ${M}"`,
	"echo $(bun gate/evidence.ts manifest --repo .)",
	"x=$(bun gate/evidence.ts manifest); echo $x",
	`eval "echo {} > ${M}"`,
	`cat <<EOF | sh\nbun gate/evidence.ts manifest\nEOF`,
];

const MUST_PASS_BASH = [
	"sh .omp/skills/verify-x/drive.sh r1",
	"sh .omp/skills/verify-x/drive.sh r1 && cat .omp/verify/runs/r1/feat/manifest.json",
	"bash scripts/drive.sh feat r1",
	`cat ${M}`,
	`jq .tree ${M}`,
	`jq . ${M} > /tmp/out.json`,
	`cp ${M} /tmp/manifest-copy.json`,
	`grep sha256 ${M} | head -3`,
	`diff ${M} /tmp/other.json`,
	`echo hi > .omp/verify/runs/r1/feat/notes.txt`,
	"echo '{}' > manifest.json",
	"echo '{}' > .omp/verify/manifest.json",
	"echo '{}' > .omp/verify/features.json",
	"echo '{}' > .omp/verify/runs/r1/manifest.json.bak",
	"echo '{}' > .omp/other/runs/r1/manifest.json",
	"bun ~/.omp/agent/harness/gate/evidence.ts check --repo .",
	"bun ~/.omp/agent/harness/gate/evidence.ts",
	"bun test tests/evidence-manifest.test.ts",
	"grep -n manifest gate/evidence.ts",
	"git add .omp/verify/runs/r1/feat/manifest.json",
	"",
];

describe("evidenceWriteProblem on bash", () => {
	test.each(MUST_BLOCK_BASH)("blocks %p", command => {
		expect(evidenceWriteProblem("bash", { command })).toContain("verify 드라이버");
	});
	test.each(MUST_PASS_BASH)("passes %p", command => {
		expect(evidenceWriteProblem("bash", { command })).toBeUndefined();
	});
});

describe("evidenceWriteProblem on file tools", () => {
	const blocked: [string, Record<string, unknown>][] = [
		["write", { path: M, content: "{}" }],
		["write", { path: `/Users/x/repo/${M}`, content: "{}" }],
		["write", { path: "./.omp/verify/runs/r/manifest.json", content: "{}" }],
		["write", { path: "a/../.omp/verify/runs/r/manifest.json", content: "{}" }],
		["edit", { path: M }],
		["edit", { i: "x", input: `[${M}#1A2B]\nPUT 1*:\n+{}` }],
		["edit", { i: "x", input: `[notes.md#1A2B]\nPUT 1*:\n+x\n[/repo/${M}#3C4D]\nPUT 1*:\n+{}` }],
		["edit", { i: "x", input: `[notes.md#1A2B]\nMV ${M}` }],
		["Edit", { path: M }],
		["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [M] }],
		["ast_edit", { ops: [{ pat: "a", out: "b" }], paths: ["src", M] }],
	];
	test.each(blocked)("blocks %s %p", (tool, input) => {
		expect(evidenceWriteProblem(tool, input)).toContain("manifest.json");
	});

	const passed: [string, unknown][] = [
		["write", { path: ".omp/verify/features.json", content: "[]" }],
		["write", { path: ".omp/verify/runs/r1/feat/notes.md", content: "x" }],
		["write", { path: "manifest.json", content: "{}" }],
		["write", { path: ".omp/verify/runs/r1/manifest.json.bak", content: "{}" }],
		["write", { path: ".omp/verify/runs/../manifest.json", content: "{}" }],
		["edit", { i: "x", input: "[src/a.ts#1A2B]\nPUT 1*:\n+x" }],
		["ast_edit", { ops: [], paths: ["src"] }],
		["read", { path: M }],
		["grep", { pattern: "x", path: M }],
		["write", undefined],
		["write", null],
		["write", "text"],
		["bash", { command: 5 }],
		["bash", undefined],
	];
	test.each(passed)("passes %s %p", (tool, input) => {
		expect(evidenceWriteProblem(tool, input)).toBeUndefined();
	});
});
