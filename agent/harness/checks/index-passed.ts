import { realpathSync } from "node:fs";
import { reusablePasses } from "../gate/index-print.ts";
import { message } from "../gate/util.ts";

const COMMIT_CHECK_LIMIT_MS = 15_000;

const [repo, ...pairs] = process.argv.slice(2);
const expected: Record<string, string> = {};
for (const pair of pairs) {
	const at = pair.indexOf("=");
	expected[pair.slice(0, at)] = pair.slice(at + 1);
}

try {
	const names = await reusablePasses(realpathSync(repo), expected, AbortSignal.timeout(COMMIT_CHECK_LIMIT_MS));
	if (names.length > 0) console.log(names.join("\n"));
} catch (error) {
	console.error(`pre-commit: the gate's recorded passes were not checked (${message(error)}); running everything`);
}
