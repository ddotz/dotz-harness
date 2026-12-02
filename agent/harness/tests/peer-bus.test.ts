import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerPeerBus from "../../extensions/peer-bus.ts";
import { slotName, slugOf } from "../checkouts/slots.ts";
import { claim, liveClaims, type PeerRecord } from "../peers/bus.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Tool = { name: string; execute(id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
type Sent = { message: { customType: string; content: string; display: boolean }; options: { deliverAs?: string; triggerTurn?: boolean } };
type Called = { text: string; isError: boolean };

interface Peer {
	start(): Promise<void>;
	switchSession(): Promise<void>;
	agentStart(): Promise<void>;
	stop(): Promise<void>;
	drain(): void;
	call(name: string, params: unknown): Promise<Called>;
	sent: Sent[];
}

const schema = { optional: () => schema };
const zod = { object: () => schema, string: () => schema };

let dir: string;
let work: string;
const started: Peer[] = [];

function live(id: string, kind = "main", cwd = work): Peer {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, Tool>();
	const sent: Sent[] = [];
	const pi = {
		zod,
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		sendMessage: (message: Sent["message"], options: Sent["options"]) => sent.push({ message, options }),
		getSessionName: () => undefined,
	};
	const bus = registerPeerBus(pi as never);
	const ctx = { cwd, agent: { kind }, sessionManager: { getSessionId: () => id }, ui: { notify: () => undefined } };
	const fire = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
	};
	const peer: Peer = {
		start: () => fire("session_start"),
		switchSession: () => fire("session_switch"),
		agentStart: () => fire("agent_start"),
		stop: () => fire("session_shutdown"),
		drain: () => bus.drain(),
		call: async (name, params) => {
			const tool = tools.get(name);
			if (!tool) throw new Error(`no tool ${name}`);
			const result = await tool.execute("call", params, undefined, undefined, ctx);
			return { text: result.content.map(part => part.text).join("\n"), isError: result.isError === true };
		},
		sent,
	};
	started.push(peer);
	return peer;
}

const OVNFS_SCRIPT = '#!/bin/sh\ncat "$FAKE_OVNFS_DIR/ls.json"\n';
const originalPath = process.env.PATH;
const originalFake = process.env.FAKE_OVNFS_DIR;
let fakeDir: string;

function listing(rows: { name: string; path: string; source: string }[]): void {
	const checkouts = rows.map(row => ({ ...row, base: "b_0", git: true, dirty: false, created: "2026-11-23T00:00:00Z", touched: "2026-11-23T00:00:00Z" }));
	writeFileSync(join(fakeDir, "ls.json"), JSON.stringify({ checkouts }));
}

function repoAt(path: string): string {
	mkdirSync(path, { recursive: true });
	execFileSync("git", ["init", "-q", path]);
	return path;
}

const recordOf = (id: string): PeerRecord => JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as PeerRecord;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "peers-"));
	work = realpathSync(mkdtempSync(join(tmpdir(), "peers-work-")));
	fakeDir = mkdtempSync(join(tmpdir(), "peers-fake-"));
	mkdirSync(join(fakeDir, "bin"));
	writeFileSync(join(fakeDir, "bin", "ovnfs"), OVNFS_SCRIPT);
	chmodSync(join(fakeDir, "bin", "ovnfs"), 0o755);
	listing([]);
	process.env.PATH = `${join(fakeDir, "bin")}:${originalPath}`;
	process.env.FAKE_OVNFS_DIR = fakeDir;
	process.env.HARNESS_PEERS_DIR = dir;
	process.env.HARNESS_PEERS_WATCH = "0";
});

afterEach(async () => {
	for (const peer of started.splice(0)) await peer.stop();
	setSystemTime();
	process.env.PATH = originalPath;
	if (originalFake === undefined) delete process.env.FAKE_OVNFS_DIR;
	else process.env.FAKE_OVNFS_DIR = originalFake;
	delete process.env.HARNESS_PEERS_DIR;
	delete process.env.HARNESS_PEERS_WATCH;
	rmSync(dir, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
	rmSync(fakeDir, { recursive: true, force: true });
});

describe("peer bus", () => {
	test("a message reaches the named session once, as a turn-starting aside naming the sender", async () => {
		const a = live("01a1aaaa-0000-0000-0000-00000000aaaa");
		const b = live("01a1bbbb-0000-0000-0000-00000000bbbb");
		await a.start();
		await b.start();
		const bName = (await a.call("peer_list", {})).text.match(/(\S+-bbbb)/)?.[1];
		expect(bName).toBeDefined();
		expect((await a.call("peer_send", { to: bName, message: "please rerun the gate tests" })).isError).toBe(false);
		b.drain();
		b.drain();
		a.drain();
		expect(b.sent).toHaveLength(1);
		expect(b.sent[0].message.content).toContain("please rerun the gate tests");
		expect(b.sent[0].message.content).toContain("-aaaa");
		expect(b.sent[0].options).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(a.sent).toHaveLength(0);
	});

	test("a message sent while the recipient is down arrives once when it resumes, and not again after another restart", async () => {
		const id = "01a1cccc-0000-0000-0000-00000000cccc";
		const a = live("01a1aaaa-0000-0000-0000-00000000aaaa");
		const b = live(id);
		await a.start();
		await b.start();
		await b.stop();
		writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, name: "lane-g", cwd: work, pid: process.pid, startedAt: "" }));
		expect((await a.call("peer_send", { to: "lane-g", message: "while you were away" })).isError).toBe(false);
		const back = live(id);
		await back.start();
		expect(back.sent.map(sent => sent.message.content).join()).toContain("while you were away");
		await back.stop();
		const again = live(id);
		await again.start();
		again.drain();
		expect(back.sent).toHaveLength(1);
		expect(again.sent).toHaveLength(0);
	});

	test("an unknown or dead peer is an error that lists the live sessions", async () => {
		const a = live("01a1aaaa-0000-0000-0000-00000000aaaa");
		const b = live("01a1bbbb-0000-0000-0000-00000000bbbb");
		await a.start();
		await b.start();
		writeFileSync(join(dir, "01a1dead-0000-0000-0000-00000000dead.json"), JSON.stringify({ id: "01a1dead-0000-0000-0000-00000000dead", name: "ghost", cwd: work, pid: 2 ** 22 + 7, startedAt: "" }));
		const result = await a.call("peer_send", { to: "ghost", message: "hi" });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("-bbbb");
		expect((await a.call("peer_list", {})).text).not.toContain("ghost");
	});

	test("a subagent registers nothing and cannot send", async () => {
		const main = live("01a1aaaa-0000-0000-0000-00000000aaaa");
		const worker = live("01a1eeee-0000-0000-0000-00000000eeee", "sub");
		await main.start();
		await worker.start();
		expect((await main.call("peer_list", {})).text).not.toContain("-eeee");
		expect((await worker.call("peer_send", { to: "all", message: "x" })).isError).toBe(true);
	});
});

describe("peer bus in checkout slots", () => {
	const A = "01a1aaaa-0000-0000-0000-00000000aaaa";
	const B = "01a1bbbb-0000-0000-0000-00000000bbbb";
	let folder: string;
	let slot1: string;
	let slot2: string;
	let name1: string;
	let name2: string;

	beforeEach(() => {
		folder = repoAt(join(work, "app"));
		slot1 = repoAt(join(work, "co", "main-app-1"));
		slot2 = repoAt(join(work, "co", "main-app-2"));
		name1 = slotName(slugOf(folder), 1);
		name2 = slotName(slugOf(folder), 2);
		expect(name1).toBe("main-app-1");
		listing([
			{ name: name1, path: slot1, source: folder },
			{ name: name2, path: slot2, source: folder },
		]);
	});

	test("sessions in two slots of one folder are the same repo, and `to: all` reaches the other", async () => {
		const a = live(A, "main", slot1);
		const b = live(B, "main", slot2);
		await a.start();
		await b.start();
		expect(recordOf(A).repo).toBe(folder);
		expect(recordOf(B).repo).toBe(folder);
		expect(recordOf(A).tree).toBe(slot1);
		expect(recordOf(B).tree).toBe(slot2);
		expect((await a.call("peer_list", {})).text).toContain("[same repo]");
		expect((await a.call("peer_send", { to: "all", message: "land first" })).isError).toBe(false);
		b.drain();
		expect(b.sent).toHaveLength(1);
		expect(b.sent[0].message.content).toContain("land first");
		expect(a.sent).toHaveLength(0);
	});

	test("a session in a slot and one in the folder itself share the repo and keep their own trees", async () => {
		const inSlot = live(A, "main", slot1);
		const inFolder = live(B, "main", folder);
		await inSlot.start();
		await inFolder.start();
		expect(recordOf(A).repo).toBe(folder);
		expect(recordOf(B).repo).toBe(folder);
		expect(recordOf(A).tree).toBe(slot1);
		expect(recordOf(B).tree).toBe(folder);
		expect((await inFolder.call("peer_list", {})).text).toContain("[same repo]");
		expect((await inFolder.call("peer_send", { to: "all", message: "hello slot" })).isError).toBe(false);
		inSlot.drain();
		expect(inSlot.sent).toHaveLength(1);
	});

	test("a session in a folder outside any slot records its git toplevel as repo and tree", async () => {
		const other = repoAt(join(work, "other"));
		const peer = live(A, "main", other);
		await peer.start();
		expect(recordOf(A).repo).toBe(other);
		expect(recordOf(A).tree).toBe(other);
	});

	test("a slot session below the slot root is still in the slot's folder and tree", async () => {
		mkdirSync(join(slot1, "pkg"));
		const peer = live(A, "main", join(slot1, "pkg"));
		await peer.start();
		expect(recordOf(A).repo).toBe(folder);
		expect(recordOf(A).tree).toBe(slot1);
	});

	test("join in a slot removes that slot's launch claim and leaves another slot's, at start and at switch", async () => {
		claim(dir, name1, process.pid, Date.now());
		claim(dir, name2, process.pid, Date.now());
		const peer = live(A, "main", slot1);
		await peer.start();
		expect(liveClaims(dir, Date.now()).map(held => held.slot)).toEqual([name2]);
		claim(dir, name1, process.pid, Date.now());
		await peer.switchSession();
		expect(liveClaims(dir, Date.now()).map(held => held.slot)).toEqual([name2]);
	});

	test("a session outside every slot leaves all claims alone", async () => {
		claim(dir, name1, process.pid, Date.now());
		const peer = live(A, "main", folder);
		await peer.start();
		expect(liveClaims(dir, Date.now()).map(held => held.slot)).toEqual([name1]);
	});

	test("a record file that went missing is written again, unchanged, at the next agent_start", async () => {
		const peer = live(A, "main", slot1);
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await peer.start();
		const before = recordOf(A);
		rmSync(join(dir, `${A}.json`));
		expect(existsSync(join(dir, `${A}.json`))).toBe(false);
		setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
		await peer.agentStart();
		expect(recordOf(A)).toEqual(before);
		expect(before.startedAt).toBe("2026-01-01T00:00:00.000Z");
	});
});
