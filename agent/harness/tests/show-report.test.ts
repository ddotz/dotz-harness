import { expect, test } from "bun:test";
import { type ReportMessage, showReport } from "../gate/show-report.ts";

function drive(mode: string | undefined) {
	const sent: ReportMessage[] = [];
	const notes: { text: string; level: string }[] = [];
	const host = { sendMessage: (message: ReportMessage) => void sent.push(message) };
	const ctx = { mode, ui: { notify: (text: string, level: "info" | "warning" | "error") => void notes.push({ text, level }) } };
	showReport(host, ctx, { title: "doctor: 1 issue(s)", markdown: "**Issues**\n\n- one", level: "warning" });
	return { sent, notes };
}

test("in the terminal a report is a transcript block kept out of the model context", () => {
	const { sent, notes } = drive("tui");
	expect(notes).toEqual([]);
	expect(sent).toEqual([{ customType: "harness-report", display: true, excludeFromContext: true, content: "**doctor: 1 issue(s)**\n\n**Issues**\n\n- one" }]);
});

test("outside the terminal a report is one notification at its level", () => {
	for (const mode of ["rpc", "json", "print", undefined]) {
		const { sent, notes } = drive(mode);
		expect(sent).toEqual([]);
		expect(notes).toEqual([{ text: "doctor: 1 issue(s)\n**Issues**\n\n- one", level: "warning" }]);
	}
});
