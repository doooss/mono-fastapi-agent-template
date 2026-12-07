# What is this PR?

<!-- Title = Conventional Commits, e.g. `feat(<scope>): add ...` — the type label is applied automatically -->
<!-- One sentence on what changed, then the key logic. Call out risk / deploy impact (env, DB migration, Dockerfile) here -->

## Links

<!-- Optional — issue, related PR or external ticket only. Do not list docs -->

## Why PR?

- [ ] New feature
- [ ] Refactoring
- [ ] Bug fix
- [ ] Documentation
- [ ] Build · package manager · dependency update
- [ ] Code style (ruff)
- [ ] Tests
- [ ] UI

## Changes

<!-- commits:start (auto-generated — overwritten on every push) -->

_The commit list is filled in automatically when the PR is opened or pushed._

<!-- commits:end -->

## Ship gate

<!-- Work through `/pstack:poteto-mode`. Each item = evidence you ran, not a claim -->

- [ ] Local checks — `uv run poe check-types` · `uv run poe lint` · `uv run poe test` · `uv run poe test:e2e` · `check-types:web` · `lint:web` · `test:web` · `build:web`
- [ ] Proved on the real artifact — ran it, not just "it compiles" (`principle-prove-it-works`)
- [ ] Fresh-context review — blocking findings fixed (`/pstack:interrogate`)
- [ ] Smallest change — no dead code, no restating comments (`/pstack:no-comments`)
