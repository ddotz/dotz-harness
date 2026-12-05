# dotz-core

A lightweight, methodology-neutral deterministic coding gate and autonomous-continuation core: extensions, the done gate,
the worker guard, core rules, model roles, and instruction files. It bundles zero methodology skills so skill packs stay
decoupled and optional. It targets omp (installed via `SETUP.md`) and includes hook adapters for Claude Code and Antigravity
under `adapters/`.

## Set up a machine

Install omp, clone this repo, and ask your agent to follow `SETUP.md`. The final step runs
`bun agent/harness/setup-verify.ts`, which compares the installed files and dependencies against this checkout.

## Layout

| path | what | installed |
|---|---|---|
| `agent/` | extensions, harness code (`harness/gate`, `harness/guard`), `RULES.md`, `config.yml`, rules, `AGENTS.md` | `~/.omp/agent/` |
| `agent/AGENTS.md` | global instructions and autonomous execution contract | `~/.omp/agent/AGENTS.md` |
| `SETUP.md` | setup and shipping instructions | no |
| `adapters/` | Claude Code and Antigravity hook adapters and their launcher | launchers only (`SETUP.md`) |
| `.omp/`, `hooks/` | gate file, rule kit, and commit hooks for this repo | no |

## What the harness enforces

`agent/harness/rule-coverage.md` lists every rule with the code and test that enforce it.

Always-on anti-cheat & deterministic safety:
- A main session cannot stop while its change holds weakened gate files, lint/type suppressions, skipped tests, failing
  checks of the repo's `.omp/gate.json`, failing project `.omp/lint/` rules, or edited source with nothing run after it.
- Workers cannot push, publish, or deploy; protected paths and recursive globs cannot be deleted; verify `manifest.json`
  files cannot be written directly.
- Markdown bold, headings, and tables in a terminal reply are stripped on display instead of refused.

Opt-in style & process toggles (OFF by default):
- `DONE_GATE_NO_COMMENTS=1`: refuse new non-doc, non-`why(...)` comments on added lines.
- `DONE_GATE_STRICT_FORMS=1`: refuse net new `any` (outside tests) and swallowed errors (`catch {}`, `.catch(() => {})`).
- `DONE_GATE_MISTAKES=1`: block stopping on repeated unresolved mistake obligations.

## Working on it

Edit under `agent/`, never directly in `~/.omp/agent`. Run `cd agent/harness && bun run check` (typecheck, lint ratchet, and
tests); the pre-commit hook runs the same checks (`git config core.hooksPath hooks`). Re-run `SETUP.md` to apply changes to
your machine.

Freeze until 2026-12-09: a commit may not add lines net under `agent/`; `hooks/pre-commit` refuses one that does. A fix for a
logged incident is the one exception (`HARNESS_FREEZE_INCIDENT=<log path or id>`).

The Claude Code and Antigravity hooks are adapters in `adapters/claude/` and `adapters/agy/`, which import the core by
relative path. Their host directories (`~/.claude/hooks`, `~/.gemini/config/plugins/dotz-core/hooks`) hold only copies of
`adapters/launcher.ts` and two-line stubs, which run the adapters from a snapshot of the HEAD commit, so a change reaches
them when it is committed, not when it is saved; `HARNESS_WORKING_TREE=1` makes a hook load the working tree instead. The
commit hook typechecks the adapters with the core and runs their tests, so a core change that breaks them is refused there.
`adapters/claude/hooks.json` wires the three Claude Code adapters (`bash-guard`, `bash-outcome`, `done-gate`) in plugin
format for a host that ships its own copy and runs them directly; the guards' bun-only and Chrome/Playwright refusals stay
off unless that copy's `machine-rules.json` turns them on.

## Defaults you may want to change

- `agent/config.yml`: the model of each role (`modelRoles`) and the memory backend (`memory`, `mnemopi`).
- The bun-only and no-Chrome rules, and the notice and reply language, are opt-in machine rules, off until a machine's
  `machine-rules.json` turns them on (`SETUP.md`, section "Machine rules").

## License

MIT — see [LICENSE](LICENSE). Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
