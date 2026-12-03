import { resolve } from "node:path";

export type ToolKind = "shell" | "read" | "edit" | "write" | "search" | "subagent" | "swarm" | "other";

const SHELL_TOOLS = new Set(["run_command", "bash"]);
const READ_TOOLS = new Set(["read_file", "view_file", "read"]);
const EDIT_TOOLS = new Set(["edit_file", "replace_file_content", "multi_replace_file_content", "edit", "ast_edit"]);
const WRITE_TOOLS = new Set(["write_file", "write_to_file", "write"]);
const SEARCH_TOOLS = new Set(["grep_search", "find_by_name", "list_dir", "grep", "glob", "mcp_dotz_dotz_search", "mcp_dotz_dotz_find", "dotz_search", "dotz_find"]);

const PRINCIPLE_PATH_RE = /\b(principle-[a-z0-9]+(?:-[a-z0-9]+)*)(?:\.md|\/SKILL\.md)?\b/;
const SKILL_PATH_RE = /\/skills\/([a-z0-9][a-z0-9-]*)\/(?:SKILL\.md|playbooks\/|references\/)/i;

function str(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const val = obj[key];
		if (typeof val === "string" && val.length > 0) return val;
	}
	return undefined;
}

export function classifyTool(toolName: string): ToolKind {
	const name = toolName.toLowerCase();
	if (SHELL_TOOLS.has(name)) return "shell";
	if (READ_TOOLS.has(name)) return "read";
	if (EDIT_TOOLS.has(name)) return "edit";
	if (WRITE_TOOLS.has(name)) return "write";
	if (SEARCH_TOOLS.has(name)) return "search";
	if (name === "invoke_subagent") return "subagent";
	if (name === "swarm") return "swarm";
	return "other";
}

export function commandOf(args: Record<string, unknown> | undefined): string | undefined {
	if (!args) return undefined;
	return str(args, "CommandLine", "commandLine", "command");
}

export function targetPathOf(args: Record<string, unknown> | undefined, cwd?: string): string | undefined {
	if (!args) return undefined;
	const raw = str(args, "Path", "TargetFile", "AbsolutePath", "path", "file_path", "SearchPath", "SearchDirectory", "DirectoryPath");
	if (!raw) return undefined;
	return cwd && !raw.startsWith("/") && !raw.startsWith("~") ? resolve(cwd, raw) : raw;
}

export function toOmpToolCall(toolName: string, args: Record<string, unknown> | undefined): { tool: string; input: Record<string, unknown> } {
	const record = args ?? {};
	const kind = classifyTool(toolName);
	if (kind === "shell") return { tool: "bash", input: { command: commandOf(record) ?? "" } };
	if (kind === "read") return { tool: "read", input: { path: targetPathOf(record) ?? "" } };
	if (kind === "edit") return { tool: "edit", input: { path: targetPathOf(record) ?? "" } };
	if (kind === "write") return { tool: "write", input: { path: targetPathOf(record) ?? "" } };
	if (kind === "search") {
		const mapped = toolName.toLowerCase().includes("find") || toolName.toLowerCase().includes("glob") ? "glob" : "grep";
		return { tool: mapped, input: { path: targetPathOf(record) ?? "" } };
	}
	if (kind === "subagent" || kind === "swarm") return { tool: "task", input: record };
	return { tool: toolName.toLowerCase(), input: record };
}

export function extractSkillReads(toolName: string, args: Record<string, unknown> | undefined): string[] {
	if (classifyTool(toolName) !== "read") return [];
	const path = targetPathOf(args);
	if (!path) return [];
	const found: string[] = [];
	const principle = PRINCIPLE_PATH_RE.exec(path)?.[1];
	if (principle) found.push(principle);
	const skill = SKILL_PATH_RE.exec(path)?.[1];
	if (skill) found.push(skill);
	return [...new Set(found)];
}

export function isNonEvidenceAgyTool(toolName: string): boolean {
	const name = toolName.toLowerCase();
	return (
		READ_TOOLS.has(name) ||
		EDIT_TOOLS.has(name) ||
		WRITE_TOOLS.has(name) ||
		SEARCH_TOOLS.has(name) ||
		name === "ask_question" ||
		name === "search_web" ||
		name === "invoke_subagent" ||
		name === "manage_subagents" ||
		name === "send_message" ||
		name === "swarm" ||
		name === "schedule" ||
		name === "search_marketplace" ||
		name === "list_plugin_accounts"
	);
}
