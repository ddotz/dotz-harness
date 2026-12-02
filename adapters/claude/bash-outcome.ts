import { appendFileSync, mkdirSync } from "node:fs";
import { historyFile, STATE_DIR } from "./log.ts";

type Input = { session_id?: unknown; tool_name?: unknown; hook_event_name?: unknown; tool_input?: { command?: unknown }; error?: unknown; tool_response?: unknown };

export function outcome(input: Input): { command: string; exitCode: number; firstErrorLine: string } {
  const command = String(input.tool_input?.command ?? "");
  if (input.hook_event_name !== "PostToolUseFailure") return { command, exitCode: 0, firstErrorLine: "" };
  const text = typeof input.error === "string" ? input.error : JSON.stringify(input.error ?? input.tool_response ?? "");
  const exitCode = Number(/Exit code (\d+)/i.exec(text)?.[1] ?? 1);
  const firstErrorLine = text.split("\n").map(l => l.trim()).find(l => l && !/^Exit code \d+$/i.test(l)) ?? "";
  return { command, exitCode: exitCode === 0 ? 1 : exitCode, firstErrorLine: firstErrorLine.slice(0, 200) };
}

export async function main(): Promise<void> {
  const input = JSON.parse(globalThis.harnessStdin ?? (await Bun.stdin.text())) as Input;
  if (input.tool_name !== "Bash") return;
  mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(historyFile(String(input.session_id ?? "")), JSON.stringify(outcome(input)) + "\n");
}

if (import.meta.main) await main();
