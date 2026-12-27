# Working in this repository

- Install with `pnpm install --frozen-lockfile`.
- `pnpm verify` (build, lint, test) must pass before a change is complete.
- `packages/shared` holds the Hub protocol as zod schemas; the Hub and agents
  both use them.
- `packages/hub`: `src/store.ts` holds SQLite data and queue rules, `src/app.ts`
  HTTP routes, `src/role-catalog.ts` the roles, `src/limits.ts` the workflow
  limits from `config/policies/limits.yaml`. Change the database by adding to
  `migrations`, not by editing an entry that has been released.
- `packages/agent-runtime`: `src/agent.ts` is the register/claim/report loop,
  `src/handlers.ts` maps a role to the code that does its work.
- `packages/web`: React UI, served by the Hub from `packages/web/dist`. `src/hub.ts`
  holds all calls to the Hub. A new API path must also go in the dev proxy in
  `vite.config.js`.
- Packages import each other's build output, so build before running vitest
  directly.
- Update the API table in `README.md` when the API changes.
- Decisions and open questions are in `working-files/plan/`.
