## What changes, and why

<!-- What a user or an agent will notice. Link the issue if there is one. -->

## How it was checked

<!-- Commands you ran and what they showed. If it touches signing, say which signing paths you covered. -->

## Checklist

- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` and `pnpm build` pass
- [ ] New packages are in `devDependencies`; `package.json` still has no `dependencies`
- [ ] No test or script can reach a real config directory or a real chain ([how](https://github.com/Fibrous-Finance/fibx/blob/main/CONTRIBUTING.md#tests-must-not-touch-your-wallet))
- [ ] User-visible changes are under `[Unreleased]` in `CHANGELOG.md`
- [ ] No keys, session files or RPC URLs in the diff, the tests or this description
