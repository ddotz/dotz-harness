import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { withFileLock } from "../../../../agent/harness/hosts/session.ts";
import { PLUGIN_DATA, initHarnessEnv } from "./paths.ts";
import { stateFilePath } from "./state.ts";

export interface BaseHookInput {
	conversationId?: string;
	workspacePaths?: string[];
	transcriptPath?: string;
	artifactDirectoryPath?: string;
	modelName?: string;
	lastUserInput?: string;
	hookEventName?: string;
	cwd?: string;
}

export interface ToolCallPayload {
	id?: string;
	name?: string;
	args?: Record<string, unknown>;
}

export interface PreToolUseInput extends BaseHookInput {
	toolCall?: ToolCallPayload;
	stepIdx?: number;
}

export interface PostToolUseInput extends BaseHookInput {
	toolCall?: ToolCallPayload;
	stepIdx?: number;
	error?: string;
}

export interface PreInvocationInput extends BaseHookInput {
	invocationNum?: number;
	initialNumSteps?: number;
}

export interface StopInput extends BaseHookInput {
	executionNum?: number;
	terminationReason?: string;
	error?: string;
	fullyIdle?: boolean;
	continuationActive?: boolean;
}

export function logHookError(hook: string, error: unknown): void {
	try {
		const dir = join(PLUGIN_DATA, "harness", "logs");
		mkdirSync(dir, { recursive: true });
		const msg = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
		appendFileSync(join(dir, "agy-hooks-errors.log"), `[${new Date().toISOString()}] ${hook}: ${msg}\n`, "utf8");
	} catch {
		return;
	}
}

export async function readHookInput<T extends BaseHookInput>(): Promise<T> {
	const raw = globalThis.harnessStdin ?? (await new Response(Bun.stdin.stream()).text());
	if (!raw.trim()) return {} as T;
	const parsed: unknown = JSON.parse(raw);
	return typeof parsed === "object" && parsed !== null ? (parsed as T) : ({} as T);
}

export async function runHook<T extends BaseHookInput, R extends object>(
	hookName: string,
	fallback: R,
	handler: (input: T) => Promise<R> | R,
	shouldSkip?: (input: T) => boolean,
): Promise<void> {
	initHarnessEnv();
	let output: R = fallback;
	try {
		const input = await readHookInput<T>();
		if (!shouldSkip?.(input)) {
			output = await withFileLock(`${stateFilePath(input.conversationId || "default")}.lock`, async () => handler(input));
		}
	} catch (error) {
		logHookError(hookName, error);
		output = fallback;
	}
	process.stdout.write(`${JSON.stringify(output)}\n`);
}
