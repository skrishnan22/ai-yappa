# AGENTS.md

This is a [Flue](https://flueframework.com) project: agents are TypeScript functions.

Implementation source of truth: `SLACK_AGENT_SPEC.md`. Milestone scope: `SLACK_AGENT_HANDOFF.md`. Glossary: `CONTEXT.md`. ADR status: `docs/adr/README.md`.

## Layout

- `src/agents/` — agent modules. `'use agent'` at the top; every exported capitalized function is an agent. `Coworker` is the conversation owner. Dispatch-only; do not mount `createAgentRouter` for it.
- `src/agents/coworker-durable-object.ts` — the Coworker module's `cloudflare` extension: a 2 s Agents SDK keepAlive heartbeat, so a turn reset mid-run (deploy, eviction) resumes within ~2 s instead of ~30 s. Imported only in workerd, because `@flue/runtime/cloudflare` loads `cloudflare:workers`.
- `src/channels/slack.ts` — verified Slack ingress. It also serves the interactions route and keeps planning threads quiet. A mention in any channel, or any DM (`slack.direct_message`), may create a Coworker; an unmentioned channel thread reply continues only if `getAgentInstance` finds one. There is no no-repo refusal: without a default repo the Coworker attaches one with `attach_repo` (`src/agents/attach-repo.ts`). Loaded by `app.ts` only, so `flue run` does not need a signing secret.
- `src/channels/slash-command.ts` — `/aiyappa openai connect|status|disconnect` and `/aiyappa models`. Connect/disconnect need `codexAdminIds`; status and models are open to the workspace (Slack does not share slash commands with Slack Connect organizations). Device codes appear only in the ephemeral reply.
- `src/channels/invocation-args.ts` + `src/agents/model-choice.ts` — `$model:` / `$effort:` in the first mention pick from `modelAliases` in `src/config.ts` (ADR 0021); the choice lives in `initialData.modelChoice`.
- `src/skills/` — deployment Agent Skills: `<name>/SKILL.md`, imported in `index.ts` (Flue packages and validates each import at build). The Coworker mounts them with `useSkill`, so the model activates one from its description; `/<name>` in a mention (`invocation.ts`) makes the Coworker tell the model to call `activate_skill` first, with a finish guard like the Slack reply's. Vitest stubs `.md` imports; `pnpm run build` checks the real packaging.
- `src/channels/slack-reply.ts` — thread-bound reply tool. Without `SLACK_BOT_TOKEN`, the tool returns the text and does not post. Its `images` upload rendered artifacts after the message (`slack-upload.ts`); an upload failure is reported, not thrown, so the model does not repost.
- `src/sandboxes/daytona.ts` — Flue `SandboxFactory` over an already-created Daytona container sandbox. Application code owns create/stop/start; stop/start preserves files but not RAM or processes.
- `src/sandboxes/coworker-sandbox.ts` — the one factory the Coworker always mounts. Its `tools` list carries the visual tools; without a repo the sandbox is empty and has no file or shell tools. Flue only swaps sandboxes when `useSandbox` presence flips, so it delegates: after `attach_repo`, the next file or shell call creates the Daytona sandbox.
- `src/visuals/` — `render_visual` and `browse_page` (ADR 0025): pi `AgentTool`s mounted through the sandbox factory, the only Flue path whose results keep image blocks. Rendering launches Browser Run Chromium per call over templates in `public/render/` (scripts in `render/`, bundled by `pnpm run build:render`); PNGs live in R2 (`ARTIFACTS`). `visual-runtime.ts` holds the bindings, set by `cloudflare.ts`, so `flue run` has no visual tools.
- `src/integrations/mcp-catalog.ts` — deploy-time Integration Catalog; Coworker resolves Worker secrets at render and mounts via `useMcpConnection`.
- `src/integrations/mcp-setup-fetch.ts` — the `fetch` each catalog mount uses: it bounds `initialize`, `notifications/initialized`, and `tools/list` to 5 s each (Flue's `timeoutMs` does not reach `initialize`), passes tool calls through, and skips a server whose setup timed out for 60 s in that isolate.
- `src/integrations/codex-auth/` — `CodexAuth` Durable Object (one instance, `getByName('default')`) owning the encrypted Codex Credential and pi's locked OAuth refresh. Only access tokens leave it. Exported from `src/cloudflare.ts`.
- `src/integrations/web-search/` — Exa/Parallel REST adapters + optimistic failover router behind native `web_search` / `web_fetch`.
- `src/planning/` — the decision log (`card_revisions`), planning sessions (`planning_sessions`), card blocks, and the store holder. Stored in the app's single D1 database (`APP_DB`) beside memory; migrations live in `migrations/`. Tests get a fresh, migrated, real D1 (Miniflare, via wrangler's `getPlatformProxy`) from `openTestDatabase()` in `src/testing/d1.ts`.
- `src/channels/planning-interactions.ts` — Decide, Reopen, and the Decide modal (ADR 0023). Writes D1 before it responds; redraw and dispatch run under `waitUntil`.
- `src/agents/planning-tools.ts` — `ask_decision`, `reword_decision`, `list_decisions`, `end_planning`.
- `src/config.ts` — default repo per channel and Codex admin list. The GitHub App installation, not the channel map, is the access boundary (ADR 0024); `src/channels/admit.ts` refuses users from other organizations (ADR 0022).
- `src/app.ts` — route map. Slack channel only.
- `src/cloudflare.ts` — Worker-level exports and non-HTTP handlers.
- `wrangler.jsonc` — Worker config; every agent needs a Durable Object migration entry (`Coworker` → `FlueCoworkerAgent`). Application-owned Durable Objects (`CodexAuth`) also need a hand-declared binding.

## Commands

- `pnpm flue run src/agents/coworker.ts --message "Hi"` — run the agent locally, no server. Slack dispatch will not fire.
- `pnpm run dev` — start the dev server. Slack Events URL is `/channels/slack/events`.
- `pnpm run deploy` — build and deploy the Worker. Merges to `main` run this from `.github/workflows/deploy.yml`.
- `pnpm run check:types` — typecheck.
- `pnpm test` — Vitest (`src/**/*.test.ts`).
- While iterating, run `pnpm test <file>`. Run the full suite once before a PR, not concurrently with build or typecheck.
- `pnpm run lint` / `pnpm run fmt:check` — Oxlint and Oxfmt (also CI).
- `pnpm run gitleaks` — local secret scan (`gitleaks` on PATH; `brew install gitleaks`). Pre-commit runs staged lint/format plus `gitleaks:staged`. CI uses `ghcr.io/gitleaks/gitleaks:v8.30.1`.
- `pnpm flue docs search <query>` — search the Flue docs from the terminal (then `flue docs read <path>`).
- `pnpm flue add` — list blueprints for adding channels, sandboxes, and databases.

## Conventions

- Destructure object parameters in function and method signatures instead of accepting an `args` or `options` object and reading its fields in the body. Keep whole domain objects intact when the function works with or forwards the object itself.

- Check optional values by truthiness (`if (x)`, `if (!x)`, `x ? a : b`), not `x !== undefined`, when no falsy value is meaningful: objects, arrays, functions, non-empty string-literal unions, and strings or numbers where `''` or `0` would also mean "absent". Keep `=== undefined` where `''`, `0`, or `false` is a real value, and in generics whose type parameter could be falsy. Oxlint cannot enforce this (the anti-slop rules have no type information), so review does.

## Domain docs

Issues and specs as local Markdown: `docs/agents/issue-tracker.md`. Domain context: `docs/agents/domain.md`.
