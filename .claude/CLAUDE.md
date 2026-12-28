@../AGENTS.md

## Notes

- Respect hooks that change formatting; don't hand-format or re-run a formatter.
- Read [.agents/repo.md](../.agents/repo.md) for this repo's specific contract before your first
  change, and [.agents/train.md](../.agents/train.md) before you push a branch or open a pull
  request: it says how a change lands here.

## Git

- **Never** add `Co-Authored-By` to commit messages.
- **Never** add "Generated with Claude Code" or any similar attribution to commits or PR
  descriptions.

## Other

- **Never** use an empty catch block — log (`console.warn`/`console.error`) or re-throw.
