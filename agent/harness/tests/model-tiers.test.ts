import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Data, escalationTarget, gainStep, type Model, resolveRoles } from "../model-tiers/plan.ts";

const AGENT = join(import.meta.dir, "..", "..");
const data = (): Data => JSON.parse(readFileSync(join(AGENT, "harness", "model-tiers.json"), "utf8"));
const ALL = ["minimal", "low", "medium", "high", "xhigh", "max"];
const model = (id: string, levels = ALL): Model => ({ provider: "anthropic", id, levels });
const models = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-mythos-5-2", "claude-haiku-5-5"].map(id => model(id));
const shipped = {
	default: "anthropic/claude-opus-5-5:medium",
	slow: "anthropic/claude-opus-5-5:high",
	task: "anthropic/claude-sonnet-5-5:high",
	plan: "anthropic/claude-mythos-5-2:high",
	deep: "anthropic/claude-mythos-5-2:max",
	tiny: "anthropic/claude-haiku-5-5:low",
};
const resolve = (current: Record<string, string>, applied: Record<string, string> = shipped, list = models) => resolveRoles({ data: data(), current, applied, models: list });

test("every role the policy manages holds its resolved value in the shipped config", () => {
	const config = Bun.YAML.parse(readFileSync(join(AGENT, "config.yml"), "utf8")) as { modelRoles: Record<string, string> };
	const { set, userSet, research } = resolve(config.modelRoles, config.modelRoles);
	expect(config.modelRoles).toMatchObject(set);
	expect(userSet).toEqual([]);
	expect(research).toEqual([]);
});

test("a newly picked model runs at its sweet spot and the role above it follows to the next gaining level", () => {
	const { set } = resolve({ ...shipped, default: "anthropic/claude-sonnet-5-5:low" });
	expect(set.default).toBe("anthropic/claude-sonnet-5-5:high");
	expect(set.slow).toBe("anthropic/claude-sonnet-5-5:xhigh");
});

test("a level the user changed on the same model stays, and the role above it builds on that level", () => {
	const { set, userSet } = resolve({ ...shipped, default: "anthropic/claude-opus-5-5:high" });
	expect(userSet).toEqual(["default"]);
	expect(set.default).toBeUndefined();
	expect(set.slow).toBe("anthropic/claude-opus-5-5:xhigh");
});

test("a derived role the user wrote over stays", () => {
	const { set, userSet } = resolve({ ...shipped, deep: "anthropic/claude-opus-5-5:high" });
	expect(userSet).toEqual(["deep"]);
	expect(set.deep).toBeUndefined();
});

test("a picked model without a sweet spot keeps its value and is queued for research once", () => {
	const gpt = "openai/gpt-6:high";
	const { set, research } = resolve({ ...shipped, task: gpt, plan: gpt }, shipped, [...models, { provider: "openai", id: "gpt-6", levels: ALL }]);
	expect(set.task).toBeUndefined();
	expect(set.plan).toBeUndefined();
	expect(set.deep).toBe("openai/gpt-6:xhigh");
	expect(research).toEqual(["sweet spot for openai/gpt-6"]);
});

test("a fixed effort is clamped to the levels the model supports", () => {
	const { set } = resolve(shipped, shipped, models.map(m => (m.id === "claude-haiku-5-5" ? model(m.id, ["medium", "high"]) : m)));
	expect(set.tiny).toBe("anthropic/claude-haiku-5-5:medium");
});

test("the gaining step skips a benchmark plateau, steps one level without points, and stays at the top", () => {
	expect(gainStep(data(), "anthropic/claude-mythos-5-2", "high", ALL)).toBe("max");
	expect(gainStep(data(), "openai/gpt-6", "high", ALL)).toBe("xhigh");
	expect(gainStep(data(), "anthropic/claude-mythos-5-2", "high", ["low", "medium", "high"])).toBe("high");
});

test("every shipped sweet spot carries benchmark points as level -> [index, usd per task]", () => {
	for (const spot of Object.values(data().sweetSpots)) {
		expect(Object.keys(spot.points ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"]);
		for (const point of Object.values(spot.points ?? {})) expect(point.map(value => typeof value)).toEqual(["number", "number"]);
	}
});

const roles = Object.values(shipped);

test("the escalation target is the next level, or the cheaper point of another role's model that reaches it", () => {
	expect(escalationTarget(data(), "anthropic/claude-sonnet-5-5:high", roles)).toBe("anthropic/claude-opus-5-5:high");
	expect(escalationTarget(data(), "anthropic/claude-opus-5-5:high", roles)).toBe("anthropic/claude-opus-5-5:xhigh");
	expect(escalationTarget(data(), "anthropic/claude-mythos-5-2:high", roles)).toBe("anthropic/claude-mythos-5-2:xhigh");
});

test("the top level has nowhere higher to go and a model without points steps one level on itself", () => {
	expect(escalationTarget(data(), "anthropic/claude-mythos-5-2:max", roles)).toBe("anthropic/claude-mythos-5-2:max");
	expect(escalationTarget(undefined, "anthropic/claude-sonnet-5-5:high", roles)).toBe("anthropic/claude-sonnet-5-5:xhigh");
	const bare = data();
	for (const spot of Object.values(bare.sweetSpots)) delete spot.points;
	expect(escalationTarget(bare, "anthropic/claude-sonnet-5-5:high", roles)).toBe("anthropic/claude-sonnet-5-5:xhigh");
});

test("only a model some role uses is a target, and a dearer point never is", () => {
	const d = data();
	d.sweetSpots["anthropic/claude-opus-4-1"] = { ...d.sweetSpots["anthropic/claude-opus-5-5"], points: { low: [60, 0.01], medium: [60, 0.01], high: [60, 0.01], xhigh: [60, 0.01], max: [60, 0.01] } };
	expect(escalationTarget(d, "anthropic/claude-sonnet-5-5:high", roles)).toBe("anthropic/claude-opus-5-5:high");
	expect(escalationTarget(d, "anthropic/claude-sonnet-5-5:xhigh", roles)).toBe("anthropic/claude-opus-5-5:xhigh");
	expect(escalationTarget(d, "anthropic/claude-sonnet-5-5:high", ["anthropic/claude-sonnet-5-5:high"])).toBe("anthropic/claude-sonnet-5-5:xhigh");
});
