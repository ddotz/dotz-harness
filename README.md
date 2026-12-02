# dotz-harness

An omp coding harness as a repo: extensions, the done gate, the worker guard, rules, model roles, skills, and instruction
files. A stock omp install plus this repo reproduces the same environment on any machine. It targets omp (installed via
`SETUP.md`) and includes hook adapters for Claude Code and Antigravity under `adapters/`.

## Set up a machine

Install omp, clone this repo, and ask your agent to follow `SETUP.md`. The final step runs
`bun agent/harness/setup-verify.ts`, which compares the installed files and dependencies against this checkout.

## Layout

| path | what | installed |
|---|---|---|
| `agent/` | extensions, harness code (`harness/gate`, `harness/guard`), `RULES.md`, `config.yml`, agents, rules, skills, `AGENTS.md` | `~/.omp/agent/` |
| `agent/skills/` | skills, one folder each | `~/.omp/agent/skills/` (part of `agent/`) |
| `agent/AGENTS.md` | global instructions | `~/.omp/agent/AGENTS.md` |
| `SETUP.md` | setup and shipping instructions | no |
| `adapters/` | Claude Code and Antigravity hook adapters and their launcher | launchers only (`SETUP.md`) |
| `.omp/`, `hooks/` | gate file, rule kit, and commit hooks for this repo | no |

## What the harness enforces

`agent/harness/rule-coverage.md` lists every rule with the code and test that enforce it. In short: a main session cannot
stop while its change holds new comments, lint suppressions, skipped tests, more swallowed errors or `any` than before, a
failing check of the repo's gate file, a repeated recorded mistake still unresolved, or edited source with nothing run after
it; markdown bold, headings, and tables in a reply are stripped on display instead of refused; workers cannot push, publish,
or deploy.

## Working on it

Edit under `agent/`, never directly in `~/.omp/agent`. Run `cd agent/harness && bun run check` (typecheck, lint ratchet, and
tests); the pre-commit hook runs the same checks (`git config core.hooksPath hooks`). Re-run `SETUP.md` to apply changes to
your machine.

Freeze until 2026-12-09: a commit may not add lines net under `agent/`; `hooks/pre-commit` refuses one that does. A fix for a
logged incident is the one exception (`HARNESS_FREEZE_INCIDENT=<log path or id>`).

The Claude Code and Antigravity hooks are adapters in `adapters/claude/` and `adapters/agy/`, which import the core by
relative path. Their host directories (`~/.claude/hooks`, `~/.gemini/config/plugins/harness-foundation/hooks`) hold only
copies of `adapters/launcher.ts` and two-line stubs, which run the adapters from a snapshot of the HEAD commit, so a change
reaches them when it is committed, not when it is saved; `HARNESS_WORKING_TREE=1` makes a hook load the working tree
instead. The commit hook typechecks the adapters with the core and runs their tests, so a core change that breaks them
is refused there. `adapters/claude/hooks.json` wires the three Claude Code adapters (`bash-guard`, `bash-outcome`,
`done-gate`) in plugin format for a host that ships its own copy and runs them directly; the guards' bun-only and
Chrome/Playwright refusals stay off unless that copy's `machine-rules.json` turns them on.

## The author's defaults

Some choices are the author's and you may want to change them:

- `agent/config.yml`: the model of each role (`modelRoles`) and the memory backend (`memory`, `mnemopi`).
- Many skills (`ulw` and its playbooks, `bro`, `ketchup`, `teach` and others) tell the agent to reply in Korean, and some
  guard refusals are worded in Korean.
- The bun-only and no-Chrome rules, and the notice and reply language, are opt-in machine rules, off until a machine's
  `machine-rules.json` turns them on (`SETUP.md`, section "Machine rules").

## License

MIT — see [LICENSE](LICENSE). Third-party components and their licenses are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
