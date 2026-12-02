import { inDotz } from "../../../../agent/harness/gate/host.ts";
import { BUDGET_MARKER, checkoutRoots, inGitRepo, relativizeRoots } from "../../../../agent/harness/guard/briefs.ts";

const WHOLE_SUITE =
	/(?<!\b(?:not|never|no|without)\s+(?:(?:run|running)\s+)?(?:the\s+)?)\b(?:whole|full|entire)\s+(?:test\s+)?suite\b|(?:테스트|스위트|suite|bun test).{0,3}전체|전체.{0,3}(?:테스트|스위트|suite|bun test)/i;
const SKIP_SUBAGENT_TYPES = new Set(["browser", "image-generator"]);
const READONLY_SUBAGENT_TYPES = new Set(["research", "comment-sicko", "deep-reviewer"]);

const BUDGET_LINE = `${BUDGET_MARKER} Final answer: at most 800 characters - outcome, changed paths, verification, blockers.`;
const DEFAULT_FOOTER = `${BUDGET_LINE}\nRead skill://ulw/worker.md before anything else.`;
const workerFooter = () => (inDotz() ? BUDGET_LINE : DEFAULT_FOOTER);

export interface BriefVerdict {
	deny?: string;
	overwrite?: Record<string, unknown>;
}

function validateBriefText(brief: string, isWriter: boolean, label: string): string[] {
	const problems: string[] = [];
	if (isWriter && !inDotz() && WHOLE_SUITE.test(brief)) {
		problems.push(
			`${label} asks a writing worker for the whole test suite; a worker runs only the tests of the files it changed and the whole suite is run once per batch in the main session. Name the affected test files instead (e.g. "bun test <files>") and run the whole suite yourself before landing`,
		);
	}
	return problems;
}

export function checkAgyWorkerCall(toolName: string, args: Record<string, unknown>, cwd: string): BriefVerdict {
	const name = toolName.toLowerCase();
	if (name === "invoke_subagent") {
		const typeName = String(args.TypeName ?? args.typeName ?? "").toLowerCase();
		if (SKIP_SUBAGENT_TYPES.has(typeName)) return {};
		const prompt = typeof args.Prompt === "string" ? args.Prompt : "";
		if (!prompt) return {};
		const isWriter = !READONLY_SUBAGENT_TYPES.has(typeName);
		const problems = validateBriefText(prompt, isWriter, `invoke_subagent(${typeName || "subagent"})`);
		if (problems.length > 0) {
			return { deny: `Worker brief rejected by harness-foundation:\n- ${problems.join("\n- ")}\nRewrite the Prompt and retry.` };
		}
		let nextPrompt = prompt.includes(BUDGET_MARKER) ? prompt : `${prompt}\n\n${workerFooter()}`;
		const workspace = String(args.Workspace ?? args.workspace ?? "inherit");
		if ((workspace === "share" || workspace === "branch") && inGitRepo(cwd)) {
			nextPrompt = relativizeRoots(nextPrompt, checkoutRoots(cwd));
		}
		return nextPrompt !== prompt ? { overwrite: { Prompt: nextPrompt } } : {};
	}

	if (name === "swarm") {
		if (args.action !== "add") return {};
		const brief = typeof args.brief === "string" ? args.brief : "";
		if (!brief) return {};
		const workspace = String(args.workspace ?? "inherit");
		const isWriter = workspace === "share" || workspace === "branch";
		const problems = validateBriefText(brief, isWriter, `swarm.add(${String(args.name ?? "worker")})`);
		if (problems.length > 0) {
			return { deny: `Worker brief rejected by harness-foundation:\n- ${problems.join("\n- ")}\nRewrite the brief and retry.` };
		}
		let nextBrief = brief.includes(BUDGET_MARKER) ? brief : `${brief}\n\n${workerFooter()}`;
		if (isWriter && inGitRepo(cwd)) {
			nextBrief = relativizeRoots(nextBrief, checkoutRoots(cwd));
		}
		return nextBrief !== brief ? { overwrite: { brief: nextBrief } } : {};
	}

	return {};
}
