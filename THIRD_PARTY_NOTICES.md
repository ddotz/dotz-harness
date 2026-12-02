# Third-Party Notices

This repository includes and adapts material from the following third-party projects under their respective licenses.

## pstack

- Repository: https://github.com/cursor/plugins
- License: MIT License
- Copyright: Copyright (c) 2026 Lauren Tan
- License texts in this repository:
  - `agent/skills/ulw/references/LICENSE-pstack`
  - `agent/skills/ulw/scripts/LICENSE-pstack`
  - `agent/skills/statechart/scripts/LICENSE-pstack`
- Components derived from or vendored from pstack:
  - Skills, playbooks, principles, references, and `agent/agents/comment-sicko.md` (each marked with a `Source: pstack ...` line)
  - `agent/skills/worktree-cleanup/scripts/audit.sh`
  - `agent/skills/ulw/scripts/` (`check-plan.ts`, `watch-pr/`)
  - `agent/skills/statechart/scripts/` (tool, test suite, and `scripts/test/corpus/`, which was vendored verbatim from pstack; its `DieHard` and `TwoPhase` fixtures are pstack's own test-corpus formulations of classic TLA+ problems)

## caldo

- Repository: https://github.com/caldoai/skills
- License: MIT License
- Copyright: Copyright (c) 2026 Maze
- License text in this repository:
  - `agent/skills/prune-tests/LICENSE-caldo`
- Components derived from caldo:
  - `agent/skills/prune-tests/SKILL.md`
