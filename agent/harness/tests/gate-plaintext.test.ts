import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { setupCommit } from "../gate/log.ts";
import { stripMarkdown } from "../gate/plaintext.ts";
import { edit, fixture, rows, session, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const COMMIT = "bd00b6c209c6ae9786c09fef7dd251b3bde65e64";
const NEWER = "a8b38b745c3710dc95298ce70313f9ab60a2b881";
const TABLE = "| name | value |\n|---|---|\n| a | 1 |";
const EXCUSE = "// workaround for the broken parser\n";
const text = (value: string) => ({ type: "text", text: value });

async function say(s: Session, ...blocks: unknown[]): Promise<void> {
	const handler = s.registered.handlers.assistant_message;
	if (!handler) throw new Error("no assistant_message handler registered");
	await handler({ message: { content: blocks } }, s.ctx);
}

function recordSetup(fx: Fixture, content: string): void {
	const dir = join(fx.base, "harness");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".setup-version"), content);
}

const changed = (reply: string): boolean => stripMarkdown(reply) !== undefined;

describe("done gate plain text: markdown in a reply never refuses a stop", () => {
	test.each([
		["bold", "Conclusion first.\nThe fix is **in place** now."],
	])("a reply with %s ends the run: no refusal, no second turn, no notice", async (_, reply) => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await say(s, text(reply));
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].findings).toBeUndefined();
		expect(s.notices).toEqual([]);
	}, 30_000);
});

describe("stripMarkdown: what the terminal is shown", () => {
	test("bold, heading and table markers are removed and the rest of the reply is kept", () => {
		const reply = ["plain line", "## Heading", "text with **bold** in it", "", "| a | b |", "|---|---|", "| 1 | 2 |", "after"].join("\n");
		expect(stripMarkdown(reply)).toBe(["plain line", "Heading", "text with bold in it", "", "- a - b", "- 1 - 2", "after"].join("\n"));
	});

	test("a reply that needs no change is undefined", () => {
		expect(stripMarkdown("")).toBeUndefined();
		expect(stripMarkdown("Done.\n- one\n- two with `code`\n\nBye.")).toBeUndefined();
	});

	test("bold-italic loses all its markers, not just the bold pair", () => {
		expect(stripMarkdown("this is ***both*** here")).toBe("this is both here");
	});

	test("fenced code, in either fence, is untouched while the text around it is stripped", () => {
		const markdown = `**bold**\n# heading\n${TABLE}`;
		const reply = `**Before**\n\`\`\`md\n${markdown}\n\`\`\`\nmiddle\n~~~\n${markdown}\n~~~\n# After`;
		expect(stripMarkdown(reply)).toBe(`Before\n\`\`\`md\n${markdown}\n\`\`\`\nmiddle\n~~~\n${markdown}\n~~~\nAfter`);
		expect(stripMarkdown(`\`\`\`md\n${markdown}\n\`\`\``)).toBeUndefined();
		expect(stripMarkdown("````\n```\n**bold**\n```\n````\n**after**")).toBe("````\n```\n**bold**\n```\n````\nafter");
		expect(stripMarkdown("text\n```\n**bold**\nmore **bold**")).toBeUndefined();
		expect(stripMarkdown("``` not a fence ```\n**bold**")).toBe("``` not a fence ```\nbold");
	});

	test("bold is a **word** pair; spaced operators, powers, globs, spreads and escaped stars are not", () => {
		const bold: [string, string][] = [["**Conclusion** first", "Conclusion first"], ["- **Label:** text", "- Label: text"], ["**`code`** wrapped", "`code` wrapped"], ["원인은 **캐시**입니다", "원인은 캐시입니다"], ["> **quoted**", "> quoted"], ["**done**, then **more**", "done, then more"], ["[**x**](http://a)", "[x](http://a)"]];
		for (const [line, shown] of bold) expect(stripMarkdown(line)).toBe(shown);
		const other = ["a ** b ** c", "2 ** 3 and x**2 + y**2", "src/**/*.ts and tests/**/*.ts", "**/*.js", "agent/** and lib/**", "f(**kwargs, **opts)", "{**a, **b}", "***** separator", "****", "\\*\\*not bold\\*\\*", "*italic* only", "**unclosed", "원인은**캐시**입니다", "The identity is (a+b)**2 - (a-b)**2 = 4ab.", "Ignore **.bak,**.tmp in the copy.", "def f(*args, **kwargs): return g(**kwargs)", "x**y**z", "**a**b"];
		for (const line of other) expect(stripMarkdown(line)).toBeUndefined();
	});

	test("a line indented 4 spaces or a tab is code: never bold, heading or table", () => {
		const code = ["Run:", "", "    echo **done**", "\techo **done**", "    # install deps", "\t## two", "    def f(*a, **kw):", "        return g(**kw)"];
		expect(stripMarkdown(code.join("\n"))).toBeUndefined();
		expect(stripMarkdown("Status output:\n\n    | PR | CI |\n    | --- | --- |\n    | #18 | ok |")).toBeUndefined();
		expect(stripMarkdown("Status output:\n\n\t| PR | CI |\n\t| --- | --- |\n\t| #18 | ok |")).toBeUndefined();
		expect(stripMarkdown("   **three spaces** are not code\n   ## nor a heading")).toBe("   three spaces are not code\n   ## nor a heading");
		expect(stripMarkdown("| a | b |\n|---|---|\n    | 1 | 2 |")).toBe("- a - b\n    | 1 | 2 |");
	});

	test("inline code is left as written", () => {
		expect(stripMarkdown("Use `**bold**` to bold, or ``**x**`` with two ticks.")).toBeUndefined();
		expect(stripMarkdown("`code` **bold** `more`")).toBe("`code` bold `more`");
		expect(stripMarkdown("| `a|b` | **c** |\n|---|---|")).toBe("- `a|b` - c");
	});

	test("a heading is 1 to 6 hashes and a space at the start of the line", () => {
		expect(stripMarkdown("# one\n## two\n###### six")).toBe("one\ntwo\nsix");
		expect(stripMarkdown("####### seven\n#123\n#hashtag\n C# is\n  # indented\n#\n#!/bin/sh")).toBeUndefined();
		expect(stripMarkdown("# **Title**")).toBe("Title");
	});

	test("a table is a pipe row followed by a separator row and the pipe rows after it; its separator rows are dropped", () => {
		expect(stripMarkdown(TABLE)).toBe("- name - value\n- a - 1");
		expect(stripMarkdown("intro\n\n  | a | b |\n  | --- | :---: |\n  | 1 | 2 |\n\n| stray |")).toBe("intro\n\n- a - b\n- 1 - 2\n\n| stray |");
		expect(stripMarkdown("| **a** | b |\n|:-:|--|\n| 1 | 2 |")).toBe("- a - b\n- 1 - 2");
		expect(stripMarkdown("|---|")).toBeUndefined();
		expect(stripMarkdown("| a | b |\n| 1 | 2 |")).toBeUndefined();
		expect(stripMarkdown("a | b\n--|--\n1 | 2")).toBeUndefined();
	});

	test("carriage returns do not matter", () => {
		expect(stripMarkdown("ok\r\n**bold**\r\n| a |\r\n|---|\r\n")).toBe("ok\r\nbold\n- a\n");
	});

	test("property: prose without markup characters is never changed", () => {
		const prose = fc.array(fc.stringMatching(/^[A-Za-z0-9 .,:;!?()가-힣-]{0,40}$/), { maxLength: 8 }).map(lines => lines.join("\n"));
		fc.assert(fc.property(prose, reply => expect(stripMarkdown(reply)).toBeUndefined()));
	});

	test("property: whatever is inside a closed fence is never changed", () => {
		const inside = fc.array(fc.string({ maxLength: 30 }).filter(line => !/^\s*(`{3,}|~{3,})\s*$/.test(line)), { maxLength: 8 });
		fc.assert(fc.property(inside, fc.constantFrom("```", "~~~", "```ts"), (lines, open) => expect(changed([open, ...lines, open.slice(0, 3), "plain tail"].join("\n"))).toBe(false)));
	});

	test("property: a bold line is stripped at its own line number, and nothing else moves", () => {
		const prose = fc.array(fc.stringMatching(/^[A-Za-z0-9 .,:;-]{0,30}$/), { maxLength: 6 });
		fc.assert(
			fc.property(prose, fc.stringMatching(/^[A-Za-z]{1,10}$/), prose, (before, word, after) => {
				const out = stripMarkdown([...before, `see **${word}** here`, ...after].join("\n"));
				expect(out).toBe([...before, `see ${word} here`, ...after].join("\n"));
			}),
		);
	});

	test("property: stripping bold and tables twice changes nothing more", () => {
		const piece = fc.constantFrom("**", "|", "---", "`", "```", "~~~", " ", "a", "\n", ":", "-");
		fc.assert(
			fc.property(fc.array(piece, { maxLength: 80 }), parts => {
				const once = stripMarkdown(parts.join(""));
				if (once !== undefined) expect(stripMarkdown(once)).toBeUndefined();
			}),
		);
	});
});

describe("done gate rows carry the harness commit", () => {
	test("a row has the commit that .setup-version holds, refused stops included", async () => {
		const fx = fixture(undefined);
		recordSetup(fx, `${COMMIT}\n`);
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", `${EXCUSE}export const a = 2;\n`);
		await say(s, text("Done."));
		expect((await s.stop())?.decision).toBe("block");
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.harness)).toEqual([COMMIT, COMMIT]);
	}, 30_000);

	test("without a .setup-version the field is left out of the row", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)).toHaveLength(1);
		expect(Object.hasOwn(rows(fx)[0], "harness")).toBe(false);
	}, 30_000);

	test("a file whose first line is not a commit id leaves the field out", async () => {
		const fx = fixture(undefined);
		recordSetup(fx, "not-a-commit\n");
		const s = session(fx);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(Object.hasOwn(rows(fx)[0], "harness")).toBe(false);
	}, 30_000);

	test("the file is read once per session: a later change shows only in the next session", async () => {
		const fx = fixture(undefined);
		recordSetup(fx, `${COMMIT}\n`);
		const s = session(fx);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		recordSetup(fx, `${NEWER}\n`);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		const later = session(fx, { id: "s2" });
		await later.prompt();
		expect(await later.stop()).toBeUndefined();
		expect(rows(fx).map(row => row.harness)).toEqual([COMMIT, COMMIT, NEWER]);
	}, 30_000);
});

describe("setupCommit: the commit the installed harness was set up from", () => {
	test("is the first line of .setup-version in the harness directory", () => {
		const fx = fixture(undefined);
		recordSetup(fx, `${COMMIT}\n`);
		expect(setupCommit()).toBe(COMMIT);
		recordSetup(fx, `${COMMIT}\r\nsecond line\n`);
		expect(setupCommit()).toBe(COMMIT);
		recordSetup(fx, `  ${NEWER}  `);
		expect(setupCommit()).toBe(NEWER);
		recordSetup(fx, "abc1234");
		expect(setupCommit()).toBe("abc1234");
	});

	test("is undefined when the file is absent, empty, or does not start with a commit id", () => {
		const fx = fixture(undefined);
		expect(setupCommit()).toBeUndefined();
		for (const content of ["", "\n", "not-a-commit\n", "main\n", "abc12\n", "ABCDEF1234567\n", `\n${COMMIT}\n`, `${COMMIT}x\n`]) {
			recordSetup(fx, content);
			expect(setupCommit()).toBeUndefined();
		}
	});
});
