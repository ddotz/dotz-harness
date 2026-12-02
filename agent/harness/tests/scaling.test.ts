import { describe, expect, test } from "bun:test";
import { expectLinear, expectQuadratic } from "./scaling.ts";

let sink = 0;

const linear = (size: number): void => {
	for (let i = 0; i < size; i++) sink += i % 7;
};

const cubic = (size: number): void => {
	for (let i = 0; i < size; i++) for (let j = 0; j < size; j++) for (let k = 0; k < size; k++) sink += (i ^ j ^ k) & 1;
};

const quadratic = (size: number): void => {
	for (let i = 0; i < size; i++) for (let j = 0; j < size; j++) sink += (i ^ j) & 1;
};

describe("expectLinear", () => {
	test("passes for a linear scan", () => {
		expectLinear(size => size, linear, 8_000_000);
	});

	test("throws for a quadratic scan", () => {
		expect(() => expectLinear(size => size, quadratic, 8000)).toThrow();
	});
});

describe("expectQuadratic", () => {
	test("passes for a quadratic scan and a linear one", () => {
		expectQuadratic(size => size, quadratic, 8000);
		expectQuadratic(size => size, linear, 8_000_000);
	});

	test("throws for a cubic scan", () => {
		expect(() => expectQuadratic(size => size, cubic, 400)).toThrow();
	});
});
