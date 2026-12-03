import { type StopInput, logHookError, runHook } from "./lib/io.ts";
import { loadConversationState, saveConversationState } from "./lib/state.ts";
import { judgeStop } from "../../../agent/harness/hosts/stop.ts";
import { readTranscriptSummary } from "./lib/transcript.ts";

interface StopOutput {
	decision?: "continue" | "allow";
	reason?: string;
}

const STOP_TIMEOUT_MS = 70_000;

function formatAgyAskRefusal(lines: string[]): string {
	return [
		"Your last reply asks the user to decide or answer something in its text. Every question or decision for the user goes through the `ask_question` tool as a form, never in the reply. Lines that ask:",
		...lines.slice(0, 5),
		...(lines.length > 5 ? [`... and ${lines.length - 5} more`] : []),
		"Call the `ask_question` tool now: one form that holds every open question, each with its options and the recommended option first with `(Recommended)`. Then write the final report again without the question.",
	].join("\n");
}

await runHook<StopInput, StopOutput>("Stop", {}, async (input) => {
	if (process.env.DONE_GATE_DISABLED === "1") return {};
	if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};

	const convId = input.conversationId || "default";
	const state = loadConversationState(convId, true);
	const transcript = readTranscriptSummary(input.transcriptPath, input.lastUserInput);
	const verdict = await judgeStop({
		state,
		conversationId: convId,
		turnKey: transcript.turnKey,
		reply: transcript.lastReply,
		userScript: transcript.userScript,
		askRefusal: formatAgyAskRefusal,
		signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
	});
	saveConversationState(state, true);
	if (verdict.kind === "refuse") return { decision: "continue", reason: verdict.reason };
	if (verdict.notice) logHookError("Stop notice", verdict.notice);
	return {};
});
