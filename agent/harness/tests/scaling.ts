import { expect } from "bun:test";

const SHRINK = 8;
const REPEATS = 5;
const BATCH_MS = 5;
const MAX_BATCH = 1000;
const FLOOR_MS = 0.001;
const SLACK = 3;

function cpuMillis<T>(input: T, run: (input: T) => unknown, times = 1): number {
	const before = process.threadCpuUsage();
	for (let index = 0; index < times; index++) run(input);
	const spent = process.threadCpuUsage(before);
	return (spent.user + spent.system) / 1000 / times;
}

function batchSize(millis: number): number {
	return Math.min(MAX_BATCH, Math.max(1, Math.ceil(BATCH_MS / Math.max(millis, FLOOR_MS))));
}

/**
 * How much more processor time `run` spends on the input `make(size)` than on `make(size / 8)`: the best of five batches each, taken alternately, a batch repeating the input until it lasts about 5 ms.
 * Linear work gives about 8, quadratic work about 64 and cubic work about 512. Processor time of this thread, not wall time or the whole process: other processes taking turns on the cores and the runtime's GC and JIT threads, whose work grows with allocation and ran a linear cell up to 29 on 2026-11-25, do not change the ratio.
 */
export function growth<T>(make: (size: number) => T, run: (input: T) => unknown, size: number): number {
	const small = make(Math.max(1, Math.floor(size / SHRINK)));
	const large = make(size);
	const smallTimes = batchSize(cpuMillis(small, run));
	const largeTimes = batchSize(cpuMillis(large, run));
	let bestSmall = Infinity;
	let bestLarge = Infinity;
	for (let repeat = 0; repeat < REPEATS; repeat++) {
		bestSmall = Math.min(bestSmall, cpuMillis(small, run, smallTimes));
		bestLarge = Math.min(bestLarge, cpuMillis(large, run, largeTimes));
	}
	return bestLarge / Math.max(bestSmall, FLOOR_MS);
}

/** Fails when `run` takes more than three times as long as linear growth from an eighth of `size` to `size` allows, which is the verdict a quadratic scan cannot pass. */
export function expectLinear<T>(make: (size: number) => T, run: (input: T) => unknown, size: number): void {
	expect(growth(make, run, size)).toBeLessThan(SHRINK * SLACK);
}

/** Like `expectLinear` for work that is quadratic on purpose and bounded by a capped input: it fails on cubic or worse growth, such as regex backtracking. */
export function expectQuadratic<T>(make: (size: number) => T, run: (input: T) => unknown, size: number): void {
	expect(growth(make, run, size)).toBeLessThan(SHRINK * SHRINK * SLACK);
}
