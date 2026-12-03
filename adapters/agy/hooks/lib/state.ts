import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BashOutcome } from "../../../../agent/harness/guard/loops.ts";
import type { RepeatRow } from "../../../../agent/harness/guard/repeat.ts";
import { emptyGateState, type HostGateState } from "../../../../agent/harness/hosts/session.ts";
import { logHookError } from "./io.ts";
import { STATE_DIR } from "./paths.ts";

export interface ConversationState extends HostGateState {
	version: 2;
	conversationId: string;
	skillsRead: string[];
	nudgedUlw: boolean;
	repeat: RepeatRow;
	failures: {
		history: BashOutcome[];
		blocked: boolean;
		told: boolean;
	};
	pendingFeedback: string[];
}

const MAX_PENDING = 20;

function safeId(conversationId: string): string {
	return conversationId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
}

export function stateFilePath(conversationId: string): string {
	return join(STATE_DIR, `${safeId(conversationId)}.json`);
}

export function textsFilePath(conversationId: string): string {
	return join(STATE_DIR, `${safeId(conversationId)}.texts.json`);
}

export function emptyState(conversationId: string): ConversationState {
	return {
		...emptyGateState(),
		version: 2,
		conversationId,
		skillsRead: [],
		nudgedUlw: false,
		repeat: { calls: [], blocked: 0, seen: Date.now() },
		failures: { history: [], blocked: false, told: false },
		pendingFeedback: [],
	};
}

export function loadConversationState(conversationId: string, withTexts = false): ConversationState {
	const path = stateFilePath(conversationId);
	if (!existsSync(path)) return emptyState(conversationId);
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ConversationState>;
		if (raw.version !== 2) return emptyState(conversationId);
		const base = emptyState(conversationId);
		const state: ConversationState = {
			...base,
			...raw,
			baselines: raw.baselines ?? base.baselines,
			sourceWrites: raw.sourceWrites ?? base.sourceWrites,
			skillsRead: Array.isArray(raw.skillsRead) ? raw.skillsRead : base.skillsRead,
			repeat: raw.repeat ?? base.repeat,
			failures: raw.failures ?? base.failures,
			pendingFeedback: Array.isArray(raw.pendingFeedback) ? raw.pendingFeedback : base.pendingFeedback,
			stopState: raw.stopState ?? base.stopState,
		};
		if (withTexts) {
			const textsPath = textsFilePath(conversationId);
			if (existsSync(textsPath)) {
				const texts = JSON.parse(readFileSync(textsPath, "utf8")) as Record<string, Record<string, string | null>>;
				for (const [repo, baseline] of Object.entries(state.baselines)) {
					baseline.baseTexts = { ...baseline.baseTexts, ...texts[repo] };
				}
			}
		}
		return state;
	} catch (error) {
		logHookError("state", `replaced unreadable ${path} with fresh state (${error instanceof Error ? error.message : String(error)})`);
		return emptyState(conversationId);
	}
}

function writeAtomic(path: string, content: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
}

export function saveConversationState(state: ConversationState, withTexts = false): void {
	mkdirSync(STATE_DIR, { recursive: true });
	const entries = Object.entries(state.baselines);
	if (withTexts || entries.some(([, baseline]) => Object.keys(baseline.baseTexts).length > 0)) {
		writeAtomic(textsFilePath(state.conversationId), JSON.stringify(Object.fromEntries(entries.map(([repo, baseline]) => [repo, baseline.baseTexts]))));
	}
	const slimBaselines = Object.fromEntries(entries.map(([repo, baseline]) => [repo, { ...baseline, baseTexts: {} }]));
	writeAtomic(stateFilePath(state.conversationId), JSON.stringify({ ...state, baselines: slimBaselines }));
}

export function queueFeedback(state: ConversationState, message: string): void {
	if (!message.trim()) return;
	if (!state.pendingFeedback.includes(message)) {
		state.pendingFeedback = [...state.pendingFeedback, message].slice(-MAX_PENDING);
	}
}

export function addSkillRead(state: ConversationState, id: string): void {
	if (id && !state.skillsRead.includes(id)) state.skillsRead.push(id);
}
