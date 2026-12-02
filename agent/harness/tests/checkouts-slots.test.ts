import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { classify, parseSlotName, pickContinue, pickNew, slotName, slugOf, type SlotRow, type SlotState, type SlotView } from "../checkouts/slots.ts";

const FOLDER = "/Users/me/Code/dotz";
const OTHER = "/Users/me/work/dotz";

const own = (n: number): SlotRow => ({ name: slotName("dotz", n), source: FOLDER });

function view(rows: readonly SlotRow[], states: Readonly<Record<string, SlotState>>): SlotView {
	return { slug: "dotz", folder: FOLDER, rows, states: new Map(Object.entries(states)) };
}

describe("slot names", () => {
	test("slotName and parseSlotName round trip for any slug and number", () => {
		fc.assert(
			fc.property(fc.string({ unit: "grapheme" }), fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (slug, n) => {
				expect(parseSlotName(slotName(slug, n), slug)).toBe(n);
			}),
		);
	});

	test("a name never parses under a different slug", () => {
		fc.assert(
			fc.property(fc.string({ unit: "grapheme" }), fc.string({ unit: "grapheme" }), fc.integer({ min: 1, max: 1_000_000 }), (slug, other, n) => {
				fc.pre(slug !== other);
				expect(parseSlotName(slotName(slug, n), other)).toBeUndefined();
			}),
		);
	});

	test("only canonical positive numbers parse", () => {
		expect(parseSlotName("main-dotz-0", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-01", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-1x", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-2-1", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-extra-1", "dotz")).toBeUndefined();
		expect(parseSlotName("omp-dotz-1", "dotz")).toBeUndefined();
		expect(parseSlotName("main-dotz-12", "dotz")).toBe(12);
	});

	test("slugOf turns a folder basename into the name part ovnfs accepts", () => {
		expect(slugOf("/Users/me/Code/dotz")).toBe("dotz");
		expect(slugOf("/Users/me/Code/Harness Foundation_v2/")).toBe("harness-foundation-v2");
		expect(slugOf("/x/--a..b--")).toBe("a-b");
		expect(slugOf("/x/한글")).toBe("folder");
	});

	test("a long basename is cut so no slot name passes the 64 characters ovnfs accepts, and the name still parses", () => {
		const long = `/x/${"abcdefghij-".repeat(12)}tail`;
		const slug = slugOf(long);
		expect(slug.length).toBeLessThanOrEqual(48);
		expect(slug.endsWith("-")).toBe(false);
		expect(slugOf(`/x/${"a".repeat(47)}-${"b".repeat(20)}`)).toBe("a".repeat(47));
		fc.assert(
			fc.property(fc.string({ unit: "grapheme", maxLength: 200 }), fc.integer({ min: 1, max: 9_999_999_999 }), (base, n) => {
				const capped = slugOf(`/x/${base}`);
				expect(slotName(capped, n).length).toBeLessThanOrEqual(64);
				expect(parseSlotName(slotName(capped, n), capped)).toBe(n);
			}),
		);
	});
});

describe("classify", () => {
	test("a holder makes the slot live even when it holds work", () => {
		expect(classify([{ pid: 1 }], { work: true })).toBe("live");
		expect(classify([{ pid: 1 }, { pid: 2 }], { work: false })).toBe("live");
	});

	test("without a holder, work parks the slot and none frees it", () => {
		expect(classify([], { work: true })).toBe("parked");
		expect(classify([], { work: false })).toBe("free");
	});
});

describe("pickNew", () => {
	test("an empty folder gets slot 1 as a new checkout", () => {
		expect(pickNew(view([], {}))).toEqual({ n: 1, recreate: false });
	});

	test("a main-dotz-1 made from another folder is skipped, not adopted", () => {
		const foreign: SlotRow = { name: "main-dotz-1", source: OTHER };
		expect(pickNew(view([foreign], {}))).toEqual({ n: 2, recreate: false });
		expect(pickNew(view([foreign], { "main-dotz-1": "free" }))).toEqual({ n: 2, recreate: false });
	});

	test("live and parked slots are never picked", () => {
		const rows = [own(1), own(2), own(3)];
		expect(pickNew(view(rows, { "main-dotz-1": "live", "main-dotz-2": "parked", "main-dotz-3": "free" }))).toEqual({ n: 3, recreate: true });
		expect(pickNew(view(rows, { "main-dotz-1": "live", "main-dotz-2": "parked", "main-dotz-3": "live" }))).toEqual({ n: 4, recreate: false });
	});

	test("the lowest free slot wins and is recreated in place", () => {
		const rows = [own(1), own(2), own(3)];
		expect(pickNew(view(rows, { "main-dotz-1": "free", "main-dotz-2": "free", "main-dotz-3": "free" }))).toEqual({ n: 1, recreate: true });
		expect(pickNew(view(rows, { "main-dotz-1": "live", "main-dotz-2": "free", "main-dotz-3": "free" }))).toEqual({ n: 2, recreate: true });
	});

	test("an absent number is chosen over a later free slot", () => {
		const rows = [own(1), own(3)];
		expect(pickNew(view(rows, { "main-dotz-1": "live", "main-dotz-3": "free" }))).toEqual({ n: 2, recreate: false });
	});

	test("a slot whose state is unknown is not picked", () => {
		expect(pickNew(view([own(1)], {}))).toEqual({ n: 2, recreate: false });
	});
});

describe("pickContinue", () => {
	const rows = [own(1), own(2), own(3)];
	const idle: Record<string, SlotState> = { "main-dotz-1": "free", "main-dotz-2": "parked", "main-dotz-3": "free" };

	test("takes the non-live slot whose session bucket has the newest file", () => {
		const sessions = new Map([["main-dotz-1", 100], ["main-dotz-2", 300], ["main-dotz-3", 200]]);
		expect(pickContinue(view(rows, idle), sessions)).toBe("main-dotz-2");
	});

	test("skips a live slot even when its session is the newest", () => {
		const sessions = new Map([["main-dotz-1", 100], ["main-dotz-2", 300], ["main-dotz-3", 200]]);
		expect(pickContinue(view(rows, { ...idle, "main-dotz-2": "live" }), sessions)).toBe("main-dotz-3");
	});

	test("ignores a slot of another folder and a slot with no session file", () => {
		const foreign: SlotRow = { name: "main-dotz-4", source: OTHER };
		const sessions = new Map([["main-dotz-4", 900], ["main-dotz-1", 100]]);
		expect(pickContinue(view([...rows, foreign], { ...idle, "main-dotz-4": "free" }), sessions)).toBe("main-dotz-1");
		expect(pickContinue(view(rows, idle), new Map())).toBeUndefined();
	});

	test("a tie goes to the lower number and an unknown state is never continued", () => {
		const sessions = new Map([["main-dotz-1", 500], ["main-dotz-3", 500]]);
		expect(pickContinue(view(rows, idle), sessions)).toBe("main-dotz-1");
		expect(pickContinue(view(rows, { "main-dotz-3": "free" }), sessions)).toBe("main-dotz-3");
	});
});
