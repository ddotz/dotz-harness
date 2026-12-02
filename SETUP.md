# Setup: turn a stock omp install into this environment

You are the agent asked to set this machine up (or update it after the repo changed). Work through the steps in order. You
are done when step 7 exits 0, not before.

This repo targets a pure omp install. Skills and global instructions live under `~/.omp/agent/`. For Claude Code and
Antigravity it installs only the hook launchers (section "Claude Code and Antigravity hooks").

There are two ways to use this harness, and this document's steps are the first:

- Your own omp: the steps below copy `agent/` into `~/.omp/agent/`, so every omp session on the machine loads it.
- Through dotz: dotz vendors a pinned copy (section "Shipping the payload to a host") into its own data folder, never
  `~/.omp/agent`. Nothing here needs to run for that.

## Before you start

- `omp --version`, `bun --version` and `git --version` must run. If omp is missing, stop and tell the user to install it.
- Run every command from the root of this repo.
- Never touch: credentials and login state, `~/.omp/agent/agent.db*`, `sessions/`, `memories/`, `cache/`, `gate-state/`,
  `harness/logs/`, `extensions/dotz/`, and any file this document does not name. Never delete a file that is not in the
  list step 1 prints.

## What goes where

| in this repo | on the machine |
|---|---|
| `agent/**` | `~/.omp/agent/**` |
| `agent/skills/<name>/**` | `~/.omp/agent/skills/<name>/**` (arrives with `agent/`) |
| `agent/AGENTS.md` | `~/.omp/agent/AGENTS.md` (a real file, not a link) |

Only files git tracks under `agent/` are installed (`git ls-files agent`), and they are all regular files.

## Steps

1. See what differs:

       bun agent/harness/setup-verify.ts

   It prints one line per difference (`missing`, `different`, `config`, `deps`, `omp`, `stale`) and exits 1 while any is
   left. A `stale` line is a file the repo deleted or renamed since the last setup that is still on the machine (step 6
   deletes it). A `payload` line is a defect of this repo, not of the machine: stop and report it.

2. Back up every path printed as `different` or `config` before you change it, keeping its path under the home directory
   (an `~/.omp/agent/AGENTS.md` that is a link from an older setup counts as `different`: move the link itself to the
   backup, so step 3 cannot write through it into its target):

       ~/.omp/agent/harness-backups/<UTC timestamp>/<path relative to ~>

3. Copy the tracked files, except the config:

       mkdir -p ~/.omp/agent
       git ls-files agent | sed 's#^agent/##' | grep -v '^config\.yml$' | rsync -a --files-from=- agent/ ~/.omp/agent/

4. Merge this repo's `agent/config.yml` into `~/.omp/agent/config.yml` (no file there: copy it):
   - every key of the repo's file gets the repo's value, nested keys included; lists are replaced whole;
   - except `modelRoles` and `setupVersion`: write them only when the machine's file does not have them, and never
     change them otherwise (the `model-tiers` extension keeps `modelRoles` current while omp runs);
   - keys only the machine's file has stay as they are.

5. Dependencies: in the harness and in every skill that has a `package.json` at its top level:

       (cd ~/.omp/agent/harness && bun install --frozen-lockfile)
       for n in $(git ls-files agent/skills | grep -E '^agent/skills/[^/]+/package\.json$' | cut -d/ -f3); do (cd ~/.omp/agent/skills/"$n" && bun install --frozen-lockfile); done

6. Updating a machine that was set up before: `~/.omp/agent/harness/.setup-version` holds the commit of the last
   setup. Delete from the machine the files the repo deleted since then (back each one up first as in step 2):

       git diff --name-status --no-renames --diff-filter=D "$(cat ~/.omp/agent/harness/.setup-version)" HEAD -- agent

   Never delete `harness/machine-rules.json` on that ground: it is the machine's own file (section "Machine rules").

7. Verify, and only then record the commit (`setup-verify.ts` compares against the commit already in `.setup-version`, so
   write it last; written first, the stale check would compare HEAD with itself):

       bun agent/harness/setup-verify.ts
       git rev-parse HEAD > ~/.omp/agent/harness/.setup-version

   Fix what the first command prints and run it again until it prints `setup verified` and exits 0; then write the
   commit.

8. Optional shell function: a main session started in a git folder opens in its own ovnfs checkout when `ovnfs` is installed.
   Add this line to `~/.zshrc` when it is not there yet (a new shell picks it up; `omp --here` or `OMP_CHECKOUT_OFF=1` runs
   `omp` in the folder as before):

       source ~/.omp/agent/harness/checkouts/omp.zsh

9. Tell the user what you cannot do: log in to omp if not logged in; items under "Not part of this repo"; and the backups
   made. Running interactive omp sessions that already load `session-restart.ts` restart themselves once `.setup-version`
   changes, as soon as each is idle with nothing typed; earlier sessions need one `/restart`.

## Machine rules (optional)

`machine-rules.json` holds one machine's opt-in rules. The repo does not ship one: with no file every rule is off, notices
are English, and the reply language follows the user's prompts. Write it by hand; setup never writes, overwrites or reports
it. Where it lives:

- omp: `~/.omp/agent/harness/machine-rules.json` (a host copy: `<HARNESS_AGENT_HOME>/harness/machine-rules.json`)
- Claude Code: `~/.claude/hooks/state/harness-home/harness/machine-rules.json`
- Antigravity: `<plugin data>/harness/machine-rules.json`

Keys, each optional:

- `bunOnly`, `noChrome` (booleans, read only when both are present): refuse npm/pnpm/yarn/npx; refuse launching Google
  Chrome.app and installing Playwright browsers.
- `noticeLanguage`: `"en"` (default) or `"ko"`, the language of the notices the user sees.
- `replyLanguage`: `"en"` or `"ko"`, the language the done gate requires of a final reply.
- `mainCheckouts.exclude`: folders (absolute, or starting with `~`; `*` is one path segment) where `omp` runs in place
  instead of in an ovnfs checkout.

Example: `{"bunOnly": true, "noChrome": true, "mainCheckouts": {"exclude": ["~/scratch"]}}`

## Claude Code and Antigravity hooks

The harness hooks of both hosts live in this repo as adapters: `adapters/claude/` (`bash-guard.ts`, `bash-outcome.ts`,
`done-gate.ts`) and
`adapters/agy/` (the plugin's `hooks/` code, `hooks.json`, `plugin.json`). The host directories hold only launchers:
`~/.claude/hooks/harness.ts` and `~/.gemini/config/plugins/harness-foundation/hooks/launcher.ts` are copies of
`adapters/launcher.ts`, each hook file there is a two-line stub that calls it, and `harness-repo` beside the launcher holds
the path of this checkout (`HARNESS_REPO` in the environment overrides it). Each hook call loads the adapter and the core
from a snapshot of this checkout's HEAD under the host's cache (`~/.claude/cache/harness/`, the plugin data's
`cache/harness/`), so edit the adapters here, commit, and the next hook call picks the commit up; uncommitted edits reach
the hooks only with `HARNESS_WORKING_TREE=1`. The bun-only and Playwright/Chrome refusals of both guards apply only where the
host's `machine-rules.json` turns them on (section "Machine rules"). `adapters/claude/hooks.json` is the same three Claude Code hooks in plugin format, run directly from
`${CLAUDE_PLUGIN_ROOT}` with no launcher, for a host that ships its own copy of the harness (such as dotz); under such a
host (`HARNESS_AGENT_HOME` set) the Claude adapters keep their state and logs in `<HARNESS_AGENT_HOME>/claude-hooks/`
instead of `~/.claude/hooks/`. Your own machine does not use it.

1. Install (writes atomically, skips equal files, removes replaced files; run from this checkout):

       (cd agent/harness && bun install --frozen-lockfile)
       bun adapters/install.ts

   Install replaces a hand-written `bash-outcome.ts` there with the stub. The plugin's `hooks.json` gets the path of the
   `bun` that ran the install. Claude Code runs the stubs only once `~/.claude/settings.json` names them: merge this into its
   `hooks` (keep entries already there; skip those it already has):

       "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/done-gate.ts prompt", "timeout": 30 }] }],
       "PreToolUse": [
         { "matcher": "Bash", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/bash-guard.ts", "timeout": 10 }] },
         { "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/done-gate.ts pre", "timeout": 15 }] }
       ],
       "PostToolUse": [
         { "matcher": "Bash", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/bash-outcome.ts", "timeout": 5 }] },
         { "matcher": "*", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/done-gate.ts post", "timeout": 15 }] }
       ],
       "PostToolUseFailure": [
         { "matcher": "Bash", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/bash-outcome.ts", "timeout": 5 }] },
         { "matcher": "*", "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/done-gate.ts post", "timeout": 15 }] }
       ],
       "Stop": [{ "hooks": [{ "type": "command", "command": "bun ~/.claude/hooks/done-gate.ts stop", "timeout": 120 }] }]

2. Verify (compares every installed file with what step 1 writes, then runs each host's guard once: `ls` passes and
   `rm -rf ~/.ssh` is refused):

       bun adapters/install.ts --verify

   Prints `adapters verified` and exits 0, or one line per `missing`, `different`, or `stale` file and exits 1.

The adapters' tests run in the pre-commit hook: `agent/harness/node_modules/.bin/tsc --noEmit -p adapters` and
`(cd adapters && bun test)`.

## Not part of this repo

- `dotz` (`~/.omp/agent/extensions/dotz`): installed from its own repository.
- Fonts or external binaries that an individual skill's instructions require.

`agent/config.yml` disables omp's reading of `~/.claude/skills` and `~/.agents/skills`, so skills installed for other tools
do not load in omp unless you enable them.

## Working on the harness

Edit under `agent/`, never in `~/.omp/agent`. Run `cd agent/harness && bun run check`, commit (enable the hook once with
`git config core.hooksPath hooks`), and repeat steps 1 to 7 to update the machine.

## Shipping the payload to a host (dotz)

A host that vendors this harness takes a pinned copy of the committed `agent/` payload, never the working tree:

    bun agent/harness/ship.ts <out dir> [--commit <rev>]

`<out dir>` must be empty or missing; `<rev>` defaults to `HEAD`. It writes `agent/` plus `SHIPPED_FROM` (the full commit
id) at the root of `<out dir>`, keeping `harness/package.json` and `harness/bun.lock` so the host runs
`bun install --frozen-lockfile` in `<out dir>/harness`.

It leaves out `config.yml`, `harness/tests/`, `harness/evals/`, `harness/lint-baseline.json`, `harness/rule-coverage.md`,
`harness/ship.ts`, `harness/machine-rules.json`, every skill's `test/` folder and `*.test.ts` file, `harness/checks/` files
not imported by runtime code, and any `This machine` heading sections in `AGENTS.md` or `RULES.md`. It refuses to finish
(exit 1, no output left) when runtime code imports an excluded file, when `agent/` contains a symbolic link, or when a file
holds a personal value not listed in `PERSONAL_EXCEPTIONS` in `ship.ts`.

A host that wants machine rules writes its own `harness/machine-rules.json` under the installed copy (section "Machine
rules"). The host sets `HARNESS_AGENT_HOME` to the installed copy so logs and state stay under
that directory instead of `~/.omp/agent`.
