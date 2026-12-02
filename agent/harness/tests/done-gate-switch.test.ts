import { afterEach, expect, test } from "bun:test";
import doneGate from "../../extensions/done-gate";

type Host = Parameters<typeof doneGate>[0];

const original = process.env.DONE_GATE_DISABLED;

afterEach(() => {
	if (original === undefined) delete process.env.DONE_GATE_DISABLED;
	else process.env.DONE_GATE_DISABLED = original;
});

function recordingHost(): { host: Host; registered: string[] } {
	const registered: string[] = [];
	const schema: Record<string, unknown> = {};
	const node = new Proxy(schema, { get: () => () => node });
	const host = {
		zod: node,
		on: (event: string) => registered.push(`on:${event}`),
		registerCommand: (name: string) => registered.push(`command:${name}`),
		registerTool: (tool: { name: string }) => registered.push(`tool:${tool.name}`),
		sendMessage: () => undefined,
	};
	return { host: host as unknown as Host, registered };
}

test("DONE_GATE_DISABLED=1 registers no handler, command or tool", () => {
	process.env.DONE_GATE_DISABLED = "1";
	const { host, registered } = recordingHost();
	doneGate(host);
	expect(registered).toEqual([]);
});

test("without the switch, or with a value other than 1, the gate registers its hooks", () => {
	for (const value of [undefined, "0", ""]) {
		if (value === undefined) delete process.env.DONE_GATE_DISABLED;
		else process.env.DONE_GATE_DISABLED = value;
		const { host, registered } = recordingHost();
		doneGate(host);
		expect(registered.length).toBeGreaterThan(0);
	}
});
