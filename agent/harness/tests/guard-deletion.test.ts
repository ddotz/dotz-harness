import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { deletionProblem } from "../guard/deletion.ts";

const HOME = "/Users/tester";
const CWD = "/Users/tester/Code/proj";
const problem = (command: string, cwd = CWD) => deletionProblem(command, cwd, HOME);

const PROTECTED_BLOCKS = [
	"rm -rf ~/.ssh",
	"rm -rf $HOME/.ssh",
	"rm -rf ${HOME}/.ssh",
	"rm -rf /Users/tester/.ssh",
	"rm -rf ~/Code/../.ssh",
	"rm ~/.gitconfig",
	"rm -f ~/.zshrc ~/.zprofile",
	"rm ~/.bashrc",
	"rm ~/.bash_profile",
	"rm ~/.profile",
	"rm -rf ~/.config",
	"rm -rf ~/.config/git",
	"rm ~/.config/gh/hosts.yml",
	"rm -rf ~/.config/omp",
	"rm -rf ~/.codex",
	"rm -rf ~/.omo/agent",
	"rm -rf ~/.claude",
	"rm -rf ~/.aside",
	"rm -rf ~/.bun",
	"rm -rf ~/.cargo/registry",
	"rm -rf '~/Pictures/Photos Library.photoslibrary'",
	"rm -rf ~/Library/Mail",
	"rm -rf ~/Library/Mobile\\ Documents",
	"rm -rf ~/Library",
	"rm -rf ~",
	"rm -rf /Users/tester",
	"rm -rf ~/.omp/agent",
	"rm ~/.omp/agent/agent.db",
	"rm -rf ~/.omp/agent/sessions",
	"rm -rf ~/.omp",
	"rmdir ~/.config",
	"unlink ~/.zshrc",
	"shred -u ~/.ssh/id_rsa",
	"trash ~/.zshrc",
	"mv ~/.zshrc /tmp/",
	"mv ~/.zshrc ~/.zshrc.bak",
	"mv -t /tmp ~/.ssh ~/.gitconfig",
	"mv --target-directory=/tmp ~/.codex",
	"find ~ -name x -delete",
	"find ~/.ssh -type f -delete",
	"find $HOME -maxdepth 1 -exec rm {} +",
	"> ~/.zshrc",
	"echo x >| ~/.profile",
	"echo x &> ~/.ssh/config",
	"cd ~ && rm -rf .ssh",
	"cd ~/.ssh && rm -rf .",
	"cd .. && cd .. && rm -rf Code/../.ssh",
	"rm -rf ~/.SSH",
	"sudo rm -rf ~/.ssh",
	"/bin/rm -rf ~/.ssh",
	"env FOO=1 rm -rf ~/.ssh",
	"\\rm -rf ~/.ssh",
	"bash -c 'rm -rf ~/.ssh'",
	"sh -c \"rm -rf $HOME/.ssh\"",
	"eval 'rm -rf ~/.ssh'",
	"echo $(rm -rf ~/.ssh)",
	"echo `rm -rf ~/.ssh`",
	"ls && rm -rf ~/.ssh",
	"d=~/.ssh; rm -rf $d",
	"rm -rf ~/.s*",
	"rm ~/.*",
	"rm ~/*",
	"rm ~/.omp/agent/agent.db*",
	"rm -rf -- ~/.ssh",
	"rm --recursive --force ~/.ssh",
	"rm -rf /tmp/x ~/.ssh",
	"rm -rf ~/{.ssh,x}",
	"rm -rf ~/.omp/agent/sessions/**/*.json",
	"rm -rf ~/{.,a}{ssh,b}",
	"rm ~/.omp/agent/sessions/{a,b}/x.json",
	"rm ~/.omp/agent/sessions/a/x.patch.bak",
	"mv ~/.omp/agent/sessions/a/x.patch /tmp/",
	"rm ~/.ssh/x.patch",
	"rm ~/.omp/agent/sessions/../../../.ssh/x.patch",
];

const GLOB_BLOCKS = [
	"rm -rf /tmp/dz-*",
	"rm -rf /tmp/dz-?",
	"rm -rf /tmp/dz-[0-9]",
	"rm -r /tmp/dz-*",
	"rm -Rf /tmp/dz-*",
	"rm -rfv /tmp/dz-*",
	"rm --recursive --force /tmp/dz-*",
	"rm -rf /tmp/dz-*/",
	"rm -rf *",
	"rm -rf ./build-*",
	"rm -rf dist/*",
	"rm -rf '/tmp/dz-*'",
	"rm -rf /tmp/keep /tmp/dz-*",
	"sudo rm -rf /var/tmp/x*",
	"cd /tmp && rm -rf dz-*",
	'rm -rf "$TMPDIR"/dz-*',
	"bash -c 'rm -rf /tmp/dz-*'",
	"rm -rf /tmp/dz-1234/*/x",
	"rm -rf ~/Code/proj/*/dist",
	"rm -rf /tmp/{a,b}-*",
	"rm -rf /tmp/scratch-*/x",
	"rm -rf /tmp/scratch*",
	"rm -rf /home/x/.omp/verify/runs/*/x",
	"rm -rf /tmp/.omp/verify/*",
];

const PASSES = [
	"rm -rf /tmp/dz-1234",
	"rm -rf /tmp/dz-{1234,1235}",
	"rm -rf /tmp/scratch-*",
	"rm -rf .omp/verify/runs/*",
	"rm -rf /tmp/proj/.omp/verify/runs/r*",
	"rm ~/.omp/agent/sessions/--proj--/abc/W9.patch",
	"rm -f ~/.omp/agent/sessions/*/*.patch",
	"rm -rf ~/.omp/agent/sessions/--proj--/**/*.patch",
	"cd /tmp && (rm x.log)",
	"rm *.log",
	"rm -rf node_modules dist",
	"rm -r build/",
	"rm -rf ~/Code/proj/dist",
	"rm -rf ~/Downloads/old",
	"rm -rf ~/.config/other-tool",
	"rm -rf ~/.omp/agent/extensions/old.ts",
	"rm ~/.omp/agent/agent.txt",
	"rm -rf ~/.ssh-backup-old",
	"rm -rf ~/.sshx",
	"rm -rf ~/.zshrc.d",
	"rm -rf ~/Library/Caches/foo",
	"rm -rf ~/Pictures/Other",
	"mv a.txt b.txt",
	"mv /tmp/x ~/.zshrc.new",
	"cp ~/.zshrc /tmp/",
	"cat ~/.ssh/config",
	"cat < ~/.ssh/config",
	"echo x >> ~/.zshrc",
	"echo x > /tmp/out.txt",
	"ls ~/.ssh",
	"find ~ -name x",
	"find . -name '*.tmp' -delete",
	"find /tmp/dz-1234 -delete",
	"find ~/Code/proj -name x -exec echo {} +",
	"cd ~/Code && rm -rf proj-old",
	"cd /tmp && rm -rf dz-1234",
	"rm -rf ~/Code/proj/../other",
	"git rm -rf --cached src",
	"echo rm -rf ~/.ssh",
	"git commit -m 'rm -rf ~/.ssh'",
	"# rm -rf ~/.ssh",
	"cat <<'EOF'\nrm -rf ~/.ssh\nmv ~/.zshrc /tmp/\nEOF",
	"cat <<EOF > /tmp/x.md\nrm -rf ~/.ssh\nEOF",
	"cat <<EOF\nrm -rf /tmp/dz-*\nEOF",
	"eval \"$CMD\"",
	"bash ./cleanup.sh",
	"source ./env.sh",
	"rm -rf \"$DIR\"",
	"find \"$ROOT\" -delete",
	"",
	"rm",
	"mv",
	"echo 'unterminated",
];

describe("deletionProblem", () => {
	test.each(PROTECTED_BLOCKS)("blocks protected path: %s", command => {
		const found = problem(command);
		expect(found, command).toBeDefined();
		expect(found).toContain("오너");
		expect(found).toContain("보호");
	});

	test.each(GLOB_BLOCKS)("blocks recursive glob: %s", command => {
		const found = problem(command);
		expect(found, command).toBeDefined();
		expect(found).toContain("glob");
		expect(found).toContain("rm -rf /tmp/dz-1234");
	});

	test.each(PASSES)("passes: %s", command => {
		expect(problem(command), command).toBeUndefined();
	});

	test("a heredoc read by a shell is scanned", () => {
		expect(problem("bash <<'EOF'\nrm -rf ~/.ssh\nEOF")).toContain("보호");
	});

	test("relative paths resolve against the given cwd", () => {
		expect(problem("rm -rf .ssh", HOME)).toContain("보호");
		expect(problem("rm -rf .ssh", CWD)).toBeUndefined();
		expect(problem("rm -rf ../../.ssh", CWD)).toContain("보호");
		expect(problem("rm -rf .", HOME)).toContain("보호");
		expect(problem("rm -rf ../..", CWD)).toContain("보호");
		expect(problem("rm -rf ..", CWD)).toBeUndefined();
	});

	test("a cd the shell may not keep (subshell, pipeline, background) does not move the working directory", () => {
		for (const command of ["(cd /tmp); rm -rf .ssh", "(cd /tmp && true); rm -rf .ssh", "cd /tmp | cat; rm -rf .ssh", "cd /tmp & rm -rf .ssh", "cd /tmp || true; rm -rf .ssh"]) {
			expect(problem(command, HOME), command).toContain("보호");
		}
		expect(problem("cd /tmp && rm -rf .ssh", HOME)).toBeUndefined();
		expect(problem("(cd /tmp); rm -rf dz-1234", HOME)).toBeUndefined();
	});

	test("a cd to an unknown directory makes later relative paths opaque, absolute ones still count", () => {
		expect(problem('cd "$X" && rm -rf .ssh')).toBeUndefined();
		expect(problem('cd "$X" && rm -rf ~/.ssh')).toContain("보호");
	});

	test("the protected message names the path and the way forward", () => {
		const found = problem("rm -rf ~/.ssh") ?? "";
		expect(found).toContain("~/.ssh");
		expect(found).toContain("정확한 경로");
		expect(found).toContain("오너가 정한");
	});

	test("a non-recursive glob in the working directory stays allowed, a recursive one is refused", () => {
		expect(problem("rm *.log")).toBeUndefined();
		expect(problem("rm -f build/*.o")).toBeUndefined();
		expect(problem("rm -rf build/*.o")).toBeDefined();
	});
});

const SAFE_WORDS = ["cat", "ls", "cp", "echo", "grep", "git", "status", "~/.ssh", "$HOME/.zshrc", "~/.config/git", "/tmp/dz-*", "*", "-rf", "-r", "&&", ";", "|", "'x y'", '"a b"', "<", ">>", "2>&1", "cd", "~", ".."];
const DELETING = /rm|mv|unlink|trash|shred|find|>/;

describe("deletionProblem properties", () => {
	test("a command without rm, mv, rmdir, unlink, trash, shred, find or > is never refused", () => {
		const words = fc.array(fc.constantFrom(...SAFE_WORDS), { maxLength: 12 }).map(parts => parts.join(" "));
		fc.assert(
			fc.property(fc.oneof(words, fc.string({ maxLength: 60 })), text => {
				fc.pre(!DELETING.test(text));
				expect(problem(text)).toBeUndefined();
			}),
			{ numRuns: 600 },
		);
	});

	test("never throws, on any string", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 120 }), text => {
				problem(text);
			}),
			{ numRuns: 600 },
		);
	});

	test("rm -rf of any single path under a protected tree root is refused", () => {
		const names = fc.stringMatching(/^[a-z0-9._-]{1,12}$/);
		const roots = fc.constantFrom("~/.ssh", "$HOME/.codex", "${HOME}/.omo", "~/.claude", "~/.config/git");
		fc.assert(
			fc.property(roots, names, (root, name) => {
				expect(problem(`rm -rf ${root}/${name}`)).toContain("보호");
			}),
			{ numRuns: 200 },
		);
	});
});
