# Architecture decisions

`SLACK_AGENT_SPEC.md` is the implementation source of truth. These ADRs are the earlier domain-modeling trail. Keep them for history. Do not treat a superseded ADR as current.

| ADR | Status vs spec |
|-----|----------------|
| 0001 One Slack workspace per deployment | Holds |
| 0002 Persist invocation inputs for recovery | Holds |
| 0003 Serialize runs per conversation | Holds |
| 0004 Settle submissions at human waits | Holds |
| 0005 One conversation object per Slack thread | Holds |
| 0006 Git as portable workspace checkpoint | Holds (spec D8) |
| 0007 Canonical append-only event log | Holds. How much maps onto Flue persistence is still an M1 question |
| 0008 Separate working context from canonical history | Holds |
| 0009 Flue as conversation runtime | Holds |
| 0010 Flue channels, defer Chat SDK | Holds. Spec §4.1 is this, via `@flue/slack` |
| 0011 One live run card per submission | Holds |
| 0012 Cloudflare control plane vs AWS sandboxes | Superseded. Control plane stays on Cloudflare. Sandbox provider is Daytona, not AgentCore |
| 0013 Credentials stay outside sandboxes | Partially superseded by ADR 0016. Reusable credentials remain outside sandboxes; the Capability Grant mechanism does not hold |
| 0014 Unknown remote tool outcomes | Principle holds (spec D9). The AgentCore one-shot mechanic is superseded by spec §4.4 (`commandId` markers and reconciling) |
| 0015 Daytona for sandbox compute | Holds (spec D2). Direct Durable Object control; container filesystem persists across stop/start; Git remains recovery truth |
| 0016 Simplify GitHub authorization inside the Worker | Holds (spec D13, D14) for **native** Credential Proxy ops. Direct trusted context policy. Its checkpoint push is superseded by ADR 0026: no token enters the sandbox |
| 0017 Open MCP catalog with deployment secrets | Holds, amended for per-row Basic auth and fixed tool allowlists. Langfuse mounts read-only trace-analysis tools; existing open Bearer mounts are unchanged |
| 0019 Model-authored Block Kit replies | Holds. Markdown by default; native model-authored blocks validated at the posting boundary. App-callback controls require implemented handlers; implemented for planning cards (ADR 0023) |
| 0020 ChatGPT subscription Model Route | Holds, except decision 6 (superseded by ADR 0021). `openai-codex` via a single `CodexAuth` Durable Object; OpenCode Go when no usable credential. Amends spec §4.1 for the admin-only `/aiyappa openai` slash command |
| 0021 Per-conversation Model Choice | Holds. `$model:` / `$effort:` in the first mention pick from `modelAliases`; a ChatGPT pick is refused while ChatGPT is not usable and falls back mid-thread |
| 0022 Channel members may use Yappa | Partially superseded by ADR 0024 (decision 1). Replaces the invoker allowlist; external Slack Connect users refused; Codex admins unchanged |
| 0023 Reversible planning decisions | Holds. Planning decisions live in a D1 card-revision log, decided only through a modal, with quiet planning sessions, Reopen, and no voting |
| 0024 The GitHub App installation is the access boundary | Holds. A mention in any channel or a DM starts a conversation; one repository per conversation, attached via `attach_repo` and checked against the installation; `channelRepos` is a default repo |
| 0025 Browser-rendered visuals and browsing | Holds for decisions 1–9, except the Excalidraw kind (not built yet). Decision 10 (interactive browsing) is not built. Diagrams and dashboards render in Cloudflare Browser Run and reach Slack as owner-uploaded PNGs; `browse_page` is read-only Quick Actions |
| 0026 Push checkpoints from the Worker | Holds. The sandbox builds a pack; the Worker pushes it over smart HTTP. Supersedes ADR 0016's sandbox push |
| 0027 Operator-only integrations | Holds. MCP servers that can read other conversations' data are for `operatorIds` only, checked at mount and on every call. Amends ADR 0017 |
