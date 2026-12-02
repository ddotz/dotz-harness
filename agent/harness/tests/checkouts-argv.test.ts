import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyArgv, OMP_COMMANDS, OMP_VALUE_FLAGS, parseOmpHelp, type ArgvClass } from "../checkouts/classify-argv.ts";

const fixture = readFileSync(join(import.meta.dir, "fixtures", "omp-help.txt"), "utf8");
const parsed = parseOmpHelp(fixture);

const classify = (argv: string[], env: Record<string, string | undefined> = {}): ArgvClass => classifyArgv(argv, OMP_COMMANDS, env);
const kind = (argv: string[], env?: Record<string, string | undefined>): string => classify(argv, env).kind;

describe("the shipped omp command and flag tables equal the recorded `omp --help`", () => {
	test("commands", () => {
		expect([...OMP_COMMANDS]).toEqual([...parsed.commands]);
	});

	test("value-taking flags", () => {
		expect([...OMP_VALUE_FLAGS].sort()).toEqual([...parsed.valueFlags]);
	});

	test("the fixture is a real help text, not an empty parse", () => {
		expect(parsed.commands.length).toBeGreaterThan(30);
		expect(parsed.commands).toContain("commit");
		expect(parsed.valueFlags).toContain("--model");
		expect(parsed.valueFlags).toContain("-e");
	});
});

describe("parseOmpHelp", () => {
	const text = [
		"FLAGS",
		"      --model=<value>   Model",
		"  -r, --resume=<value>  Resume",
		"  -p, --print           Print",
		"  # omp --model opus",
		"",
		"COMMANDS",
		"  commit         Commit things",
		"  auth-broker    Broker",
		"",
		"Environment Variables:",
		"  other          not a command",
		"  --plugin-dir <path>        Load plugin",
	].join("\n");

	test("reads commands up to the blank line and value flags with their short form", () => {
		expect(parseOmpHelp(text)).toEqual({ commands: ["commit", "auth-broker"], valueFlags: ["--model", "--plugin-dir", "--resume", "-r"] });
	});

	test("text without a COMMANDS block yields no commands", () => {
		expect(parseOmpHelp("nothing here").commands).toEqual([]);
	});
});

describe("classifyArgv: here", () => {
	for (const command of parsed.commands) {
		test(`subcommand ${command}`, () => expect(classify([command])).toEqual({ kind: "here", why: `subcommand ${command}` }));
	}

	const hereRows: [string, string[]][] = [
		["-p", ["-p", "hi"]],
		["--print", ["--print", "hi"]],
		["--print after a prompt", ["hi", "--print"]],
		["--mode", ["--mode", "rpc"]],
		["--mode=", ["--mode=json"]],
		["--cwd", ["--cwd", "/tmp"]],
		["--cwd=", ["--cwd=/tmp"]],
		["--no-session", ["--no-session"]],
		["--session-dir", ["--session-dir", "/tmp/s"]],
		["--export", ["--export", "a.jsonl"]],
		["--fork", ["--fork"]],
		["--from-claude", ["--from-claude"]],
		["--from-codex", ["--from-codex"]],
		["-h", ["-h"]],
		["--help", ["--help"]],
		["-V", ["-V"]],
		["--version", ["--version"]],
		["-r alone is the picker", ["-r"]],
		["--resume alone is the picker", ["--resume"]],
		["--resume followed by a flag is the picker", ["--resume", "--model", "x"]],
		["--resume= with an empty id", ["--resume="]],
		["--restore alone", ["--restore"]],
		["-r followed by a flag", ["-r", "-p"]],
		["-c with -p", ["-c", "-p"]],
		["a print flag after a value flag", ["--model", "opus", "-p"]],
		["--session-dir behind a resume id", ["--resume", "abc", "--session-dir", "/x"]],
		["a cluster holding p", ["-cp"]],
		["a subcommand after a flag", ["--no-lsp", "commit"]],
		["a subcommand after a value flag", ["--model", "opus", "commit"]],
		["--alias creates a shortcut and exits", ["--alias", "o"]],
	];
	for (const [name, argv] of hereRows) test(name, () => expect(kind(argv)).toBe("here"));

	for (const [name, env] of [
		["DOTZ_LANE", { DOTZ_LANE: "lane-a" }],
		["DOTZ_ORCHESTRATOR=1", { DOTZ_ORCHESTRATOR: "1" }],
		["OMP_CHECKOUT_OFF", { OMP_CHECKOUT_OFF: "1" }],
	] as const) {
		test(`env ${name}`, () => {
			expect(kind([], env)).toBe("here");
			expect(kind(["hello"], env)).toBe("here");
			expect(kind(["-c"], env)).toBe("here");
		});
	}

	test("env that is empty or not the orchestrator value does not force here", () => {
		expect(kind([], { DOTZ_LANE: "", OMP_CHECKOUT_OFF: "", DOTZ_ORCHESTRATOR: "0" })).toBe("checkout");
		expect(kind([], { DOTZ_ORCHESTRATOR: undefined })).toBe("checkout");
	});
});

describe("classifyArgv: checkout, continue, resume", () => {
	const checkoutRows: [string, string[]][] = [
		["bare", []],
		["a prompt string", ["List all .ts files in src/"]],
		["@file", ["@prompt.md"]],
		["@file and a prompt", ["@prompt.md", "@image.png", "What color is the sky?"]],
		["--model x", ["--model", "x"]],
		["--model=x", ["--model=x"]],
		["--thinking high", ["--thinking", "high"]],
		["--model commit is not the commit subcommand", ["--model", "commit"]],
		["--thinking read then a prompt", ["--thinking", "read", "fix it"]],
		["a prompt that starts like a subcommand after the first positional", ["fix it", "commit"]],
		["a boolean flag then a prompt", ["--no-lsp", "hello"]],
		["-e takes a value", ["-e", "commit", "hello"]],
		["--extension takes a value", ["--extension", "commit"]],
		["--goal takes a value", ["--goal", "commit"]],
		["--tools takes a value", ["--tools", "read,bash"]],
		["a lone dash is a positional", ["-"]],
		["a prompt after --", ["--", "hello"]],
		["a subcommand name after -- is a prompt", ["--", "commit"]],
	];
	for (const [name, argv] of checkoutRows) test(`checkout: ${name}`, () => expect(classify(argv)).toEqual({ kind: "checkout" }));

	test("-c and --continue", () => {
		expect(classify(["-c"])).toEqual({ kind: "continue" });
		expect(classify(["--continue"])).toEqual({ kind: "continue" });
		expect(classify(["--continue", "What did we discuss?"])).toEqual({ kind: "continue" });
		expect(classify(["--model", "x", "-c"])).toEqual({ kind: "continue" });
	});

	const resumeRows: [string, string[]][] = [
		["-r id", ["-r", "abc"]],
		["--resume id", ["--resume", "abc"]],
		["--resume=id", ["--resume=abc"]],
		["--restore id", ["--restore", "abc"]],
		["--restore=id", ["--restore=abc"]],
		["a path id", ["--restore", "/Users/x/.omp/agent/sessions/--p--/s.jsonl"]],
		["after other flags", ["--model", "opus", "--resume", "abc"]],
	];
	for (const [name, argv] of resumeRows) {
		test(`resume: ${name}`, () => {
			const got = classify(argv);
			expect(got.kind).toBe("resume");
			expect(got).toMatchObject({ id: argv.at(-1)?.replace(/^--[a-z]+=/, "") });
		});
	}

	test("a resume id equal to a subcommand name is an id", () => {
		expect(classify(["--resume", "commit"])).toEqual({ kind: "resume", id: "commit" });
		expect(classify(["-r", "commit"])).toEqual({ kind: "resume", id: "commit" });
	});

	test("resume wins over continue", () => {
		expect(classify(["-c", "--resume", "abc"])).toEqual({ kind: "resume", id: "abc" });
	});
});

describe("classifyArgv: argv from the user cannot reach object prototypes", () => {
	test("flag names that are Object.prototype members are plain flags", () => {
		expect(kind(["--constructor", "--__proto__", "--toString=1"])).toBe("checkout");
	});
});

describe("classifyArgv: properties over generated argv", () => {
	const word = fc.oneof(fc.string(), fc.constantFrom(...OMP_COMMANDS), fc.constantFrom("--model", "--print", "-c", "-r", "--", "-", "@f", "한국어"));
	const plain = fc.string().filter(s => !s.startsWith("-"));

	test("any argv gets a class and never throws", () => {
		fc.assert(
			fc.property(fc.array(word, { maxLength: 8 }), argv => {
				expect(["here", "checkout", "continue", "resume"]).toContain(classify(argv).kind);
			}),
		);
	});

	test("a start with DOTZ_LANE set is here whatever follows", () => {
		fc.assert(fc.property(fc.array(word, { maxLength: 8 }), argv => expect(classify(argv, { DOTZ_LANE: "x" }).kind).toBe("here")));
	});

	test("dash-free words that do not begin with a subcommand are a checkout, with any value after a value flag", () => {
		fc.assert(
			fc.property(fc.constantFrom(...OMP_VALUE_FLAGS).filter(f => f !== "--resume" && f !== "--restore" && f !== "-r" && f !== "--cwd" && f !== "--mode" && f !== "--export" && f !== "--session-dir" && f !== "--alias"), plain, fc.array(plain.filter(s => !OMP_COMMANDS.has(s)), { maxLength: 4 }), (flag, value, prompt) => {
				fc.pre(prompt.length === 0 || !OMP_COMMANDS.has(prompt[0]));
				expect(classify([flag, value, ...prompt]).kind).toBe("checkout");
			}),
		);
	});

	test("a print flag after dash-free words is always here", () => {
		fc.assert(fc.property(fc.array(plain.filter(s => s !== "--"), { maxLength: 5 }), words => expect(classify([...words, "--print"]).kind).toBe("here")));
	});

	test("a resume id is returned verbatim", () => {
		fc.assert(fc.property(plain.filter(s => s.length > 0), id => expect(classify(["--resume", id])).toEqual({ kind: "resume", id })));
		fc.assert(fc.property(fc.string({ minLength: 1 }), id => expect(classify([`--restore=${id}`])).toEqual({ kind: "resume", id })));
	});
});
