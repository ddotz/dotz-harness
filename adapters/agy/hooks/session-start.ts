import { type BaseHookInput, logHookError, runHook } from "./lib/io.ts";
import { loadConversationState, saveConversationState } from "./lib/state.ts";
import { syncPlugin } from "./sync.ts";
import { inDotz } from "../../../agent/harness/gate/host.ts";
import { ensureBaseline, findGitRoot } from "../../../agent/harness/hosts/session.ts";

interface SessionStartOutput {
	injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

await runHook<BaseHookInput, SessionStartOutput>("SessionStart", {}, async (input) => {
	let driftNotice: string | undefined;
	if (!inDotz()) {
		try {
			const synced = syncPlugin();
			if (synced.driftedCoreFiles.length > 0) {
				driftNotice = `harness-foundation sync: upstream core rules changed (${synced.driftedCoreFiles.join(", ")}). Review ~/.gemini/config/plugins/harness-foundation/rules/harness-core.md and rules/routines.md for updates, then run \`bun ~/.gemini/config/plugins/harness-foundation/hooks/gate-ctl.ts ack-core\`.`;
			}
		} catch (error) {
			logHookError("SessionStart sync", error);
		}
	}

	const convId = input.conversationId;
	if (convId) {
		const state = loadConversationState(convId);
		const candidates = [...new Set([...(input.workspacePaths ?? []), ...(input.cwd ? [input.cwd] : [])])];
		const signal = AbortSignal.timeout(8_000);
		let changed = false;
		for (const dir of candidates) {
			const repo = await findGitRoot(dir, signal);
			if (!repo || state.baselines[repo]) continue;
			await ensureBaseline(state, repo, signal);
			changed = true;
		}
		if (changed) saveConversationState(state);
	}

	return driftNotice ? { injectSteps: [{ systemMessage: { systemMessage: driftNotice } }] } : {};
});
