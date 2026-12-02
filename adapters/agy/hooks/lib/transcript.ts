import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { askedScriptOf, promptScriptOf, type Script, scriptOf } from "../../../../agent/harness/gate/report.ts";
import { extractSkillReads } from "./tool-map.ts";


interface TranscriptStep {
	step_index?: number;
	source?: string;
	type?: string;
	content?: string;
	tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
	truncated_fields?: string[] | null;
}

export interface TranscriptSummary {
	turnKey: string;
	userScript: Script | undefined;
	lastReply: string | undefined;
	skillsRead: string[];
}

function stripSystemTags(raw: string): string {
	const userReq = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1];
	const text = userReq ?? raw;
	return text
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

function parseJsonlLine(line: string): TranscriptStep | undefined {
	if (!line.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null ? (parsed as TranscriptStep) : undefined;
	} catch {
		return undefined;
	}
}

export function readTranscriptSummary(transcriptPath: string | undefined, fallbackUserInput?: string): TranscriptSummary {
	const empty: TranscriptSummary = {
		turnKey: "0",
		userScript: fallbackUserInput ? promptScriptOf(stripSystemTags(fallbackUserInput)) : undefined,
		lastReply: undefined,
		skillsRead: [],
	};
	if (!transcriptPath || !existsSync(transcriptPath)) return empty;

	let rawLines: string[];
	try {
		rawLines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean);
	} catch {
		return empty;
	}

	let fullLines: string[] | undefined;
	const loadFullLine = (idx: number): TranscriptStep | undefined => {
		if (fullLines === undefined) {
			const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
			try {
				fullLines = existsSync(fullPath) ? readFileSync(fullPath, "utf8").split("\n").filter(Boolean) : [];
			} catch {
				fullLines = [];
			}
		}
		return fullLines[idx] ? parseJsonlLine(fullLines[idx]) : undefined;
	};

	let askedScript: Script | undefined;
	let userScript: Script | undefined;
	let firmScript: Script | undefined;
	let lastUserIdx = -1;
	let turnKey = "0";
	const skills = new Set<string>();

	const steps: Array<{ idx: number; step: TranscriptStep }> = [];
	for (let i = 0; i < rawLines.length; i++) {
		const step = parseJsonlLine(rawLines[i]);
		if (!step) continue;
		steps.push({ idx: i, step });
		if (Array.isArray(step.tool_calls)) {
			for (const call of step.tool_calls) {
				if (typeof call.name === "string") {
					for (const s of extractSkillReads(call.name, call.args)) skills.add(s);
				}
			}
		}
		if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
			lastUserIdx = i;
			turnKey = String(step.step_index ?? i);
			const full = Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content") ? loadFullLine(i) ?? step : step;
			const prompt = stripSystemTags(full.content ?? "");
			if (prompt) {
				askedScript = askedScriptOf(prompt) ?? askedScript;
				userScript = promptScriptOf(prompt) ?? userScript;
				const written = scriptOf(prompt);
				if (written !== undefined && written !== "latin") firmScript = written;
			}
		}
	}

	let lastReply: string | undefined;
	for (let i = steps.length - 1; i >= 0; i--) {
		const { idx, step } = steps[i];
		if (idx <= lastUserIdx) break;
		if (step.type !== "PLANNER_RESPONSE") continue;
		const resolved = Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content") ? loadFullLine(idx) ?? step : step;
		const text = (resolved.content ?? "").trim();
		if (text.length > 0) {
			lastReply = text;
			break;
		}
	}

	const resolvedScript = askedScript ?? (userScript === "latin" && firmScript !== undefined ? firmScript : userScript) ?? firmScript ?? empty.userScript;
	return { turnKey, userScript: resolvedScript, lastReply, skillsRead: [...skills] };
}
