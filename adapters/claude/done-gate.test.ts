import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTodos } from "./done-gate.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "done-gate-home-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const env = { ...process.env, HOME: home, HARNESS_AGENT_HOME: join(home, "agent"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
for (const name of ["DONE_GATE_DISABLED", "DOTZ_RUNTIME", "DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_AGY_HOOK"]) delete (env as Record<string, string | undefined>)[name];

function repo(): string {
  const dir = join(home, `repo-${crypto.randomUUID()}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/add.ts"), "export function add(a: number, b: number): number {\n\treturn a + b;\n}\n");
  execFileSync("git", ["init", "-q"], { cwd: dir, env });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir, env });
  return dir;
}

function hook(mode: string, input: object, extra: Record<string, string> = {}): { code: number; out: { decision?: string; reason?: string; systemMessage?: string }; err: string } {
  const run = Bun.spawnSync(["bun", join(import.meta.dir, "done-gate.ts"), mode], { env: { ...env, ...extra }, stdin: Buffer.from(JSON.stringify(input)) });
  const text = run.stdout.toString().trim();
  return { code: run.exitCode, out: text ? JSON.parse(text) : {}, err: run.stderr.toString() };
}

function editTurn(session: string, dir: string, text: string) {
  expect(hook("prompt", { session_id: session, cwd: dir, prompt: "add.ts 고쳐줘" }).code).toBe(0);
  const file = join(dir, "src/add.ts");
  const call = { session_id: session, cwd: dir, tool_name: "Edit", tool_input: { file_path: file, old_string: "a + b", new_string: "a+b" } };
  expect(hook("pre", call).code).toBe(0);
  writeFileSync(file, text);
  expect(hook("post", call).code).toBe(0);
}

const stop = (session: string, dir: string, reply = "add.ts를 고쳤고 bun test로 확인했습니다.", extra: Record<string, string> = {}) =>
  hook("stop", { session_id: session, cwd: dir, last_assistant_message: reply, background_tasks: [] }, extra);

test("a suppression an edit added is refused at stop once, and the unchanged finding then passes with a notice; plain comments require DONE_GATE_NO_COMMENTS=1", () => {
  const dir = repo();
  editTurn("s-comment", dir, "export function add(a: number, b: number): number {\n\t// add the numbers\n\treturn a + b;\n}\n");
  hook("post", { session_id: "s-comment", cwd: dir, tool_name: "Bash", tool_input: { command: "bun test" } });
  const texts = JSON.parse(readFileSync(join(home, "agent/claude-hooks/state/done-gate-s-comment.texts.json"), "utf8")) as Record<string, Record<string, string>>;
  expect(Object.values(texts)[0]["src/add.ts"]).toContain("return a + b;");
  expect(stop("s-comment", dir).out).toEqual({});
  const optIn = stop("s-comment", dir, undefined, { DONE_GATE_NO_COMMENTS: "1" });
  expect(optIn.out.decision).toBe("block");
  expect(optIn.out.reason).toContain("src/add.ts");

  editTurn("s-suppress", dir, "export function add(a: number, b: number): number {\n\t// @ts-ignore add the numbers\n\treturn a + b;\n}\n");
  hook("post", { session_id: "s-suppress", cwd: dir, tool_name: "Bash", tool_input: { command: "bun test" } });
  const first = stop("s-suppress", dir);
  expect(first.out.decision).toBe("block");
  expect(first.out.reason).toContain("src/add.ts");
  const capped = stop("s-suppress", dir);
  expect(capped.out.decision).toBeUndefined();
  expect(capped.out.systemMessage).toContain("src/add.ts");
});

test("a source edit with nothing run after it is refused once; a test run clears it", () => {
  const dir = repo();
  editTurn("s-floor", dir, "export function add(a: number, b: number): number {\n\treturn b + a;\n}\n");
  expect(stop("s-floor", dir).out.reason).toContain("no verification command ran");
  editTurn("s-floor-2", dir, "export function add(a: number, b: number): number {\n\treturn a + b + 0;\n}\n");
  hook("post", { session_id: "s-floor-2", cwd: dir, tool_name: "Bash", tool_input: { command: "bun test" } });
  expect(stop("s-floor-2", dir).out).toEqual({});
});

test("gate-ok blocks the prompt and lets the next stop through once", () => {
  const dir = repo();
  editTurn("s-waive", dir, "export function add(a: number, b: number): number {\n\t// waived\n\treturn a + b;\n}\n");
  const waive = hook("prompt", { session_id: "s-waive", cwd: dir, prompt: "gate-ok: 실험용 저장소" });
  expect(waive.out.decision).toBe("block");
  expect(waive.out.reason).toContain("실험용 저장소");
  expect(stop("s-waive", dir).out).toEqual({});
});

test("a prompt that arrives while the turn is still open keeps the turn's edits and reply language", () => {
  const dir = repo();
  editTurn("s-open", dir, "export function add(a: number, b: number): number {\n\t// @ts-ignore open turn\n\treturn a + b;\n}\n");
  hook("post", { session_id: "s-open", cwd: dir, tool_name: "Bash", tool_input: { command: "bun test" } });
  expect(hook("stop", { session_id: "s-open", cwd: dir, last_assistant_message: "백그라운드 작업을 기다립니다.", background_tasks: [{ status: "running" }] }).out).toEqual({});
  hook("prompt", { session_id: "s-open", cwd: dir, prompt: "Background agent finished: report attached." });
  const refused = stop("s-open", dir);
  expect(refused.out.reason).toContain("src/add.ts:2");
  expect(refused.out.reason).not.toContain("report:language");
});

test("parallel hook processes of one session keep every record", async () => {
  const dir = repo();
  hook("prompt", { session_id: "s-par", cwd: dir, prompt: "병렬로 확인해" });
  const runs = ["p1", "p2", "p3", "p4"].map(id =>
    Bun.spawn(["bun", join(import.meta.dir, "done-gate.ts"), "pre"], { env, stdin: Buffer.from(JSON.stringify({ session_id: "s-par", cwd: dir, tool_name: "Bash", tool_use_id: id, tool_input: { command: "bun test" } })) }).exited,
  );
  expect(await Promise.all(runs)).toEqual([0, 0, 0, 0]);
  const ro = await Bun.spawn(["bun", join(import.meta.dir, "done-gate.ts"), "pre"], { env, stdin: Buffer.from(JSON.stringify({ session_id: "s-par", cwd: dir, tool_name: "Bash", tool_use_id: "ro1", tool_input: { command: "ls -la" } })) }).exited;
  expect(ro).toBe(0);
  const saved = JSON.parse(readFileSync(join(home, "agent/claude-hooks/state/done-gate-s-par.json"), "utf8"));
  expect(Object.keys(saved.gate.shellProbes).sort()).toEqual(["p1", "p2", "p3", "p4"]);
});

test("open todos keep the session going until they are done or the cap", () => {
  const dir = repo();
  const transcript = join(home, "todo.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos: [{ content: "b 만들기", status: "pending" }] } }] } }));
  hook("prompt", { session_id: "s-todo", cwd: dir, prompt: "a, b 만들어" });
  const input = { session_id: "s-todo", cwd: dir, transcript_path: transcript, last_assistant_message: "a를 만들었습니다.", background_tasks: [] };
  for (let i = 0; i < 3; i++) expect(hook("stop", input).out.reason).toContain("b 만들기");
  expect(hook("stop", input).out).toEqual({});
});

test("a file another process changed is not judged; a file this session's Bash call wrote is", () => {
  const dir = repo();
  hook("prompt", { session_id: "s-shell", cwd: dir, prompt: "확인해" });
  writeFileSync(join(dir, "src/other.ts"), "// @ts-ignore another session\nexport const other = 1;\n");
  expect(stop("s-shell", dir, "확인했습니다.").out).toEqual({});
  const bash = { session_id: "s-shell", cwd: dir, tool_name: "Bash", tool_use_id: "b1", tool_input: { command: "cat > src/shell.ts" } };
  hook("pre", bash);
  writeFileSync(join(dir, "src/shell.ts"), "// @ts-ignore written by this session\nexport const shell = 1;\n");
  hook("post", bash);
  const refused = stop("s-shell", dir, "확인했습니다.");
  expect(refused.out.reason).toContain("src/shell.ts:1");
  expect(refused.out.reason).not.toContain("other.ts");
});

test("openTodos rebuilds TodoWrite and TaskCreate/TaskUpdate state", () => {
  const asst = (...content: unknown[]) => JSON.stringify({ type: "assistant", message: { content } });
  const user = (content: unknown) => JSON.stringify({ type: "user", message: { content } });
  const use = (name: string, input: Record<string, unknown>, id = name) => ({ type: "tool_use", id, name, input });
  expect(openTodos(asst(use("TodoWrite", { todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] })))).toEqual(["b"]);
  const tasks = [
    asst(use("TaskCreate", { subject: "alpha" }, "t1")),
    user([{ type: "tool_result", tool_use_id: "t1", content: "Task #1 created successfully: alpha" }]),
    asst(use("TaskCreate", { subject: "beta" }, "t2")),
    user([{ type: "tool_result", tool_use_id: "t2", content: "Task #2 created successfully: beta" }]),
    asst(use("TaskUpdate", { taskId: "1", status: "completed" }, "t3")),
  ].join("\n");
  expect(openTodos(tasks)).toEqual(["beta"]);
});

test("in a dotz lane open todos do not hold the stop, and DONE_GATE_DISABLED=1 lets a finding through", () => {
  const dir = repo();
  const transcript = join(home, "todo-lane.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos: [{ content: "b 만들기", status: "pending" }] } }] } }));
  const lane = { DOTZ_RUNTIME: "claude", DOTZ_LANE: "lane-1" };
  hook("prompt", { session_id: "s-lane", cwd: dir, prompt: "a, b 만들어" }, lane);
  const input = { session_id: "s-lane", cwd: dir, transcript_path: transcript, last_assistant_message: "a를 만들었습니다.", background_tasks: [] };
  expect(hook("stop", input).out.reason).toContain("b 만들기");
  expect(hook("stop", input, lane).out).toEqual({});
  editTurn("s-off", dir, "export function add(a: number, b: number): number {\n\t// switched off\n\treturn a + b;\n}\n");
  expect(hook("stop", { session_id: "s-off", cwd: dir, last_assistant_message: "고쳤습니다.", background_tasks: [] }, { DONE_GATE_DISABLED: "1" }).out).toEqual({});
});
