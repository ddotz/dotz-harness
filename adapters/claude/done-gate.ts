// Done gate for Claude Code on harness-foundation's shared host gate (agent/harness/hosts). One script, four events:
//   prompt (UserPromptSubmit) starts a run: baselines the cwd repo, records the prompt's script; `gate-ok: <reason>` waives the next stop.
//   pre    (PreToolUse on edit tools and Bash) keeps an edited file's text before the edit; snapshots the baselined repos before Bash.
//   post   (PostToolUse on every tool) counts the call, records evidence calls, source writes and the files a Bash call wrote.
//   stop   (Stop) refuses while the task list has open items, then lets judgeStop decide.
// A crash exits 1, which Claude Code shows as a hook error and lets the action go ahead; only a refusal blocks.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { inDotz } from "../../agent/harness/gate/host.ts";
import { promptScriptOf, type Script } from "../../agent/harness/gate/report.ts";
import { capturePreEdit, emptyGateState, ensureBaseline, findGitRoot, type HostGateState, isReadOnlyShell, probeShell, recordShellWrites, recordToolCall, repoRelativePath, withFileLock } from "../../agent/harness/hosts/session.ts";
import { judgeStop } from "../../agent/harness/hosts/stop.ts";
import { log, STATE_DIR } from "./log.ts";

const EDIT_TOOLS: Record<string, true> = { Edit: true, Write: true, MultiEdit: true, NotebookEdit: true };
const MAX_TODO_REFUSALS = 3;
const STOP_BUDGET_MS = 100_000;
const WAIVER = /^\s*gate-ok:\s*(.+)$/s;
export const BLOCKED =
  /막혀|막힘|막혔|차단(?:됨|되어|돼|된)|권한이?\s*없|승인(?:이|을)?\s*(?:필요|받아야|대기|기다)|결정이?\s*필요|진행할\s*수\s*없|접근할\s*수\s*없|실행할\s*수\s*없|\bblocked\b|\bneeds? (?:the user|your|owner)\b|\bcan(?:no|')t (?:reach|access|proceed|run)\b/i;

// why(vendor): the harness modules keep gate logs and check passes under HARNESS_AGENT_HOME/gate-state; keep Claude's apart from omp's ~/.omp/agent.
process.env.HARNESS_AGENT_HOME ||= join(STATE_DIR, "harness-home");

const STATE_VERSION = 3;

export interface DoneGateState {
  version: typeof STATE_VERSION;
  gate: HostGateState;
  turn: string;
  closed: boolean;
  userScript?: Script;
  todoRefusals: number;
}

type Input = {
  session_id?: string;
  hook_event_name?: string;
  cwd?: string;
  tool_use_id?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  transcript_path?: string;
  last_assistant_message?: string;
  background_tasks?: { status?: string }[];
};

type Block = { type?: string; name?: string; id?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown };
type Entry = { type?: string; message?: { content?: unknown } };

const stateFile = (session: string) => join(STATE_DIR, `done-gate-${session.replace(/[^\w-]/g, "_")}.json`);

const freshState = (): DoneGateState => ({ version: STATE_VERSION, gate: emptyGateState(), turn: "", closed: true, todoRefusals: 0 });

const textsFile = (session: string) => stateFile(session).replace(/\.json$/, ".texts.json");

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * The session's state. The pre-edit texts sit in their own file, read only `withTexts` (an edit's `pre`, a prompt, a
 * stop), so the other calls of a long session do not parse and rewrite the text of every file it edited.
 */
export function loadState(session: string, withTexts = true): DoneGateState {
  const parsed = readJson<Partial<DoneGateState>>(stateFile(session), session);
  if (parsed?.version !== STATE_VERSION) return freshState();
  const state: DoneGateState = { ...freshState(), ...parsed, gate: { ...emptyGateState(), ...parsed.gate } };
  const texts = withTexts ? readJson<Record<string, Record<string, string | null>>>(textsFile(session), session) : undefined;
  if (texts) for (const [repo, baseline] of Object.entries(state.gate.baselines)) baseline.baseTexts = { ...baseline.baseTexts, ...texts[repo] };
  return state;
}

function readJson<T>(path: string, session: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) log({ hook: "done-gate", session, problem: `replaced unreadable ${path} with fresh state (${error instanceof Error ? error.message : String(error)})` });
    return undefined;
  }
}

/** Saves the state; the pre-edit texts are written when they were loaded (`withTexts`) or when the state still carries them inline from before they had their own file. */
export function saveState(session: string, state: DoneGateState, withTexts = true): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const baselines = Object.entries(state.gate.baselines);
  if (withTexts || baselines.some(([, baseline]) => Object.keys(baseline.baseTexts).length > 0)) {
    writeAtomic(textsFile(session), JSON.stringify(Object.fromEntries(baselines.map(([repo, baseline]) => [repo, baseline.baseTexts]))));
  }
  const slim = Object.fromEntries(baselines.map(([repo, baseline]) => [repo, { ...baseline, baseTexts: {} }]));
  writeAtomic(stateFile(session), JSON.stringify({ ...state, gate: { ...state.gate, baselines: slim } }));
}

/** The harness tool name and input for a Claude Code tool call, so gate/ran.ts can tell whether it ran something. */
export function ompCall(tool: string, input: Record<string, unknown>): { tool: string; input: unknown } {
  const map: Record<string, string> = { Bash: "bash", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Read: "read", Grep: "grep", Glob: "glob", TodoWrite: "todo", TaskCreate: "todo", TaskUpdate: "todo", TaskList: "todo", TaskGet: "todo", AskUserQuestion: "ask", WebSearch: "web_search", WebFetch: "web_search", Agent: "task", Task: "task", Skill: "read", ToolSearch: "read" };
  const name = map[tool] ?? tool.toLowerCase();
  return { tool: name, input: name === "write" ? { path: input.file_path } : input };
}

// why(vendor): Claude Code keeps auto memory and transcripts under ~/.claude/projects; saving a memory is not a change to the work the gate judges.
const SESSION_DATA = join(homedir(), ".claude/projects/");

const editedPath = (input: Record<string, unknown> | undefined, cwd: string): string | undefined => {
  const raw = input?.file_path ?? input?.notebook_path;
  if (typeof raw !== "string" || !raw) return undefined;
  const path = isAbsolute(raw) ? raw : resolve(cwd, raw);
  return path.startsWith(SESSION_DATA) ? undefined : path;
};

/** Open items of the session's task list, rebuilt from the transcript: the latest TodoWrite list, or TaskCreate/TaskUpdate history. */
export function openTodos(transcript: string): string[] {
  let todoWrite: { content?: string; status?: string }[] | undefined;
  const tasks = new Map<string, { subject: string; status: string }>();
  const pendingCreate = new Map<string, string>();
  for (const line of transcript.split("\n")) {
    if (!line.includes('"tool_')) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    const blocks = Array.isArray(entry.message?.content) ? (entry.message.content as Block[]) : [];
    for (const b of blocks) {
      if (b.type === "tool_use" && b.name === "TodoWrite" && Array.isArray(b.input?.todos)) todoWrite = b.input.todos as typeof todoWrite;
      if (b.type === "tool_use" && b.name === "TaskCreate" && b.id) pendingCreate.set(b.id, String(b.input?.subject ?? b.input?.title ?? "task"));
      if (b.type === "tool_result" && b.tool_use_id && pendingCreate.has(b.tool_use_id)) {
        const id = /#(\d+)|"id"\s*:\s*"?(\d+)|\btask\s+(\d+)/i.exec(JSON.stringify(b.content ?? ""));
        const taskId = id?.[1] ?? id?.[2] ?? id?.[3];
        if (taskId) tasks.set(taskId, { subject: pendingCreate.get(b.tool_use_id) ?? "task", status: "pending" });
      }
      if (b.type === "tool_use" && b.name === "TaskUpdate" && b.input?.taskId !== undefined && typeof b.input?.status === "string") {
        const task = tasks.get(String(b.input.taskId));
        if (task) task.status = b.input.status;
      }
    }
  }
  const fromTasks = [...tasks.values()].filter(t => t.status !== "completed" && t.status !== "deleted").map(t => t.subject);
  const fromTodos = (todoWrite ?? []).filter(t => t.status !== "completed").map(t => String(t.content ?? ""));
  return [...fromTodos, ...fromTasks];
}

const askRefusal = (lines: string[]) =>
  [
    "마지막 답이 사용자에게 결정이나 답을 글로 묻고 있습니다. 묻는 줄:",
    ...lines.slice(0, 5),
    "되돌릴 수 있는 일이면 묻지 말고 합리적인 기본값을 골라 이어서 하고, 고른 것을 한 줄로 알리세요. 목표가 바뀌거나 되돌릴 수 없는 일(배포, 삭제, 외부 전송, 결제)이면 AskUserQuestion 도구로 물은 뒤 최종 답을 다시 쓰세요.",
  ].join("\n");

type Output = { decision?: "block"; reason?: string; systemMessage?: string };

export async function onPrompt(input: Input, state: DoneGateState): Promise<Output> {
  const prompt = input.prompt ?? "";
  const waived = WAIVER.exec(prompt);
  if (waived) {
    state.gate.waiver = { reason: waived[1].trim(), at: Date.now() };
    return { decision: "block", reason: `done-gate: 다음 종료 한 번은 검사 없이 통과합니다 (이유: ${waived[1].trim()}). 이 프롬프트는 모델에 전달되지 않았습니다.` };
  }
  if (!state.closed) {
    const signal = AbortSignal.timeout(20_000);
    const repo = input.cwd ? await findGitRoot(input.cwd, signal) : undefined;
    if (repo) await ensureBaseline(state.gate, repo, signal);
    return {};
  }
  state.turn = crypto.randomUUID();
  state.closed = false;
  state.userScript = promptScriptOf(prompt);
  state.todoRefusals = 0;
  state.gate.baselines = {};
  state.gate.sourceWrites = {};
  state.gate.shellProbes = {};
  state.gate.shellProbeAt = {};
  state.gate.shellProbeCwd = {};
  const signal = AbortSignal.timeout(20_000);
  const repo = input.cwd ? await findGitRoot(input.cwd, signal) : undefined;
  if (repo) await ensureBaseline(state.gate, repo, signal);
  return {};
}

export async function onPreTool(input: Input, state: DoneGateState): Promise<void> {
  if (input.tool_name === "Bash") {
    if (!input.tool_use_id) return;
    const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
    if (isReadOnlyShell(command)) return;
    const signal = AbortSignal.timeout(6_000);
    const repo = input.cwd ? await findGitRoot(input.cwd, signal) : undefined;
    if (repo) await ensureBaseline(state.gate, repo, signal);
    const failures = await probeShell(state.gate, input.tool_use_id, signal, input.cwd);
    if (failures.length > 0) log({ hook: "done-gate", mode: "pre", session: input.session_id, shellProbeFailures: failures });
    return;
  }
  const path = EDIT_TOOLS[input.tool_name ?? ""] ? editedPath(input.tool_input, input.cwd ?? process.cwd()) : undefined;
  if (!path) return;
  const signal = AbortSignal.timeout(8_000);
  const repo = await findGitRoot(path, signal);
  if (!repo) return;
  capturePreEdit(await ensureBaseline(state.gate, repo, signal), repo, path);
}

export async function onPostTool(input: Input, state: DoneGateState): Promise<void> {
  const tool = input.tool_name ?? "";
  const toolInput = input.tool_input ?? {};
  let edited: { repo: string; rel: string } | undefined;
  const path = EDIT_TOOLS[tool] ? editedPath(toolInput, input.cwd ?? process.cwd()) : undefined;
  if (path) {
    const signal = AbortSignal.timeout(8_000);
    const repo = await findGitRoot(path, signal);
    const rel = repo ? repoRelativePath(repo, path) : undefined;
    if (repo && rel) {
      await ensureBaseline(state.gate, repo, signal);
      edited = { repo, rel };
    }
  }
  recordToolCall(state.gate, ompCall(tool, toolInput), edited);
  if (tool === "Bash" && input.tool_use_id) {
    const command = toolInput.command;
    const passed = input.hook_event_name === "PostToolUse" && toolInput.run_in_background !== true && typeof command === "string" ? command : undefined;
    const failures = await recordShellWrites(state.gate, input.tool_use_id, AbortSignal.timeout(4_000), passed);
    if (failures.length > 0) log({ hook: "done-gate", mode: "post", session: input.session_id, shellWriteFailures: failures });
  }
}

export async function onStop(input: Input, state: DoneGateState, transcript: string): Promise<Output> {
  if (process.env.DONE_GATE_DISABLED === "1") {
    state.closed = true;
    return {};
  }
  if ((input.background_tasks ?? []).some(t => t.status === "running")) return {};
  const reply = input.last_assistant_message ?? "";
  const open = openTodos(transcript);
  if (open.length > 0 && !inDotz() && !state.gate.waiver && !BLOCKED.test(reply) && state.todoRefusals < MAX_TODO_REFUSALS) {
    state.todoRefusals += 1;
    return {
      decision: "block",
      reason: `할 일 목록에 끝나지 않은 항목이 있습니다: ${open.slice(0, 5).join(", ")}. 멈추지 말고 이어서 끝내세요. 이미 끝났으면 상태를 completed로 바꾸고, 필요 없어졌으면 지우세요. 사용자만 풀 수 있는 이유로 막혔다면 그 이유를 답에 분명히 적고 마치세요.`,
    };
  }
  const verdict = await judgeStop({
    state: state.gate,
    conversationId: input.session_id ?? "unknown",
    turnKey: state.turn,
    reply,
    userScript: state.userScript,
    askRefusal,
    signal: AbortSignal.timeout(STOP_BUDGET_MS),
  });
  if (verdict.kind === "refuse") return { decision: "block", reason: verdict.reason };
  state.closed = true;
  return verdict.notice ? { systemMessage: verdict.notice } : {};
}

function readTranscript(path: string | undefined): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    console.error(`done-gate: transcript unreadable (${path}): ${String(error)}`);
    return "";
  }
}

export async function main(): Promise<void> {
  const mode = process.argv[2];
  try {
    const input = JSON.parse(globalThis.harnessStdin ?? (await Bun.stdin.text())) as Input;
    const session = input.session_id ?? "unknown";
    const lacks =
      mode === "stop" && typeof input.last_assistant_message !== "string" ? "last_assistant_message" : (mode === "pre" || mode === "post") && input.tool_name === "Bash" && !input.tool_use_id ? "tool_use_id" : undefined;
    if (lacks) log({ hook: "done-gate", mode, session, problem: `the ${mode} hook input has no "${lacks}", so part of the done gate is off; Claude Code changed its hook input: update adapters/claude/done-gate.ts in harness-foundation to the current fields` });
    const withTexts = mode === "stop" || mode === "prompt" || (mode === "pre" && EDIT_TOOLS[input.tool_name ?? ""] === true);
    const output = await withFileLock(`${stateFile(session)}.lock`, async (): Promise<Output> => {
      const state = loadState(session, withTexts);
      let result: Output = {};
      if (mode === "prompt") result = await onPrompt(input, state);
      else if (mode === "pre") await onPreTool(input, state);
      else if (mode === "post") await onPostTool(input, state);
      else if (mode === "stop") result = await onStop(input, state, readTranscript(input.transcript_path));
      else throw new Error(`unknown mode ${mode ?? "(none)"}; expected prompt, pre, post or stop`);
      saveState(session, state, withTexts);
      return result;
    });
    if (mode === "stop" || output.decision) log({ hook: "done-gate", mode, session, decision: output.decision ?? "allow", notice: output.systemMessage?.slice(0, 200), reason: output.reason?.slice(0, 300) });
    if (output.decision || output.systemMessage) console.log(JSON.stringify(output));
  } catch (error) {
    console.error(`done-gate ${mode}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    log({ hook: "done-gate", mode, problem: `done-gate crashed in ${mode} mode, so that check did not run (${(error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 120)}); fix adapters/claude/done-gate.ts in harness-foundation or the core module it names` });
    process.exit(1);
  }
}

if (import.meta.main) await main();
