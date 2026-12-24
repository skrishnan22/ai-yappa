# Slack Agent

Slack Agent is an internal coding coworker operated through Slack. Its native GitHub operations produce branches and pull requests; mounted MCP tools may exercise the authority selected by the deployment operator.

Implementation source of truth is `SLACK_AGENT_SPEC.md` (handoff: `SLACK_AGENT_HANDOFF.md`). This file is the glossary. `docs/adr/` is historical; see `docs/adr/README.md` for what the spec kept or replaced.

## Language

**Slack Agent Deployment**:
An isolated deployment of Slack Agent bound to exactly one Slack Workspace.
_Avoid_: Tenant, customer instance

**Slack Workspace**:
The Slack organization served by one Slack Agent Deployment.
_Avoid_: Tenant

**Configured Channel**:
A Slack channel listed in the deployment's channel→repo map. It supplies the Default Repo for new conversations there. It is not an access list: any human member of the Slack Workspace may use Yappa in any channel the bot is in or in a DM; users from another organization may not (ADR 0024).
_Avoid_: Allowed user group, authorized users, bound channel as access

**Default Repo**:
The repository a Configured Channel attaches to each new conversation from the start.

**Attached Repo**:
The one repository an Agent Conversation works on: the Default Repo, or the one the model named through `attach_repo` and code checked against the GitHub App installation. Permanent once attached; a conversation without one has no Execution Workspace.
_Avoid_: Bound repo, current repo

**Channel Adapter**:
A Flue channel integration that translates one chat provider's verified events and presentation capabilities to and from Agent Conversations. Slack is the only v1 adapter.
_Avoid_: Agent runtime, universal chat UI

**Agent Conversation**:
The durable agent state associated one-to-one with a Slack thread. It owns one Conversation Object and one Execution Workspace, advances only through explicit Agent Invocations, and may span multiple Submissions.
_Avoid_: Activated thread, session, chat

**Conversation Object**:
The Flue-generated Durable Object that exclusively owns an Agent Conversation's canonical event stream, Submission Queue, and recovery.
_Avoid_: Session object, agent process, worker

**Conversation Event**:
An immutable, versioned Flue record appended to an Agent Conversation's canonical event stream. The stream is stored transactionally and may be exported as JSONL for debugging or migration.
_Avoid_: Database row, log line, trace message

**Working Context**:
The bounded projection of current requests, recent messages, relevant observations, and older summaries assembled for a model call. Exact canonical history remains retrievable even when it is not included verbatim.
_Avoid_: Conversation Event stream, complete history

**Context Summary**:
A durable compact representation of older messages or events tied to their exact source ranges. It reduces Working Context size without replacing canonical history.
_Avoid_: Canonical history, deleted history

**Agent Invocation**:
An explicit `@mention` of the bot, or an agent-provided interactive control. Ordinary unmentioned Slack replies in a thread the bot has never joined are ignored. Unmentioned replies in an already-tracked thread continue that conversation.
_Avoid_: Thread reply, channel message

**Submission**:
The Flue-owned durable unit of work admitted from one Agent Invocation. It settles exactly once as completed, failed, or aborted.
_Avoid_: Agent Run, session, task

**Pending Question**:
A durable question left on an Agent Conversation after the asking Submission completes. A later Submission may answer it for up to seven days, after which it expires.
_Avoid_: Awaiting process, suspended Submission, open request

**Submission Queue**:
The Flue-owned durable first-in-first-out sequence of Submissions for one Agent Conversation. At most one Submission is processed at a time.
_Avoid_: Invocation Queue, message backlog, task queue

**Live Run Card**:
A persistent, thread-visible Slack Block Kit message owned one-to-one by a Submission. It is updated in place from admission through terminal outcome and presents only public progress and safe activity details.
_Avoid_: Ephemeral card, trace, console output

**Thread Context**:
The Slack thread supplied as context for an Agent Invocation, including messages that did not mention Slack Agent. Text from people in other organizations is left out. Only the Agent Invocation is treated as the request to act.
_Avoid_: Prompt, conversation history

**Invocation Snapshot**:
The durable capture of Thread Context used by one Agent Invocation. Recovery reuses this capture; Slack edits are observed only by a later invocation.
_Avoid_: Live thread, latest messages

**Tool Observation**:
The durable result of one sandbox tool execution, including its outcome, output reference, and the workspace state against which it ran.
_Avoid_: Tool memory, console log

**Unknown Tool Outcome**:
A durable record that a remote tool operation may have run but its completion and effects cannot be proven. It is neither a failed operation nor permission to retry a mutation.
_Avoid_: Tool failure, timeout, retryable error

**Model Route**:
The provider and model used by Flue for an Agent Conversation. By default it is the ChatGPT subscription (`openai-codex`) when the Codex Credential is usable and OpenCode Go otherwise; a Model Choice overrides it.
_Avoid_: Automatic model routing

**Model Choice**:
The model and thinking level the invoker picks for an Agent Conversation with `$model:` and `$effort:` in the first mention, from the deployment's alias allowlist. Recorded once at creation; later mentions cannot change it.
_Avoid_: Model switching, per-user default

**Skill**:
A packaged procedure in Agent Skills format (`SKILL.md`) that the Coworker loads on demand. Deployment skills live in `src/skills/`. The model activates one when a request matches its description, or a mention invokes one with `/<name>`. Skills in the bound repository's `.agents/skills/` are also in the catalog, but a repo skill with a deployment skill's name fails the session.
_Avoid_: Command, plugin, slash command (that is `/aiyappa`)

**Planning Session**:
A stretch of a thread, started when the model activates `grill-me` (or asks a card outside a session) and ended by `end_planning`, in which Yappa asks questions and people decide. Unmentioned replies do not reach Yappa until it ends. Session state is the D1 table `planning_sessions`.
_Avoid_: Grill session, poll

**Decision Card**:
One question Yappa posts in a Planning Session, with context, a recommendation, and optional choices, labelled D1, D2 and so on. Its state is its latest revision: decided through the **Decide** modal, or open. **Reopen** and rewording add revisions and keep history.
_Avoid_: Question, poll, vote

**Decision Log**:
The D1 table `card_revisions`, which is the authoritative record of every Decision Card revision and who decided it. The first submission on a revision wins. `plan.md` notes are scratch; the log wins.
_Avoid_: Plan, minutes

**Codex Credential**:
The deployment's single ChatGPT subscription login (OAuth access and refresh token) that the ChatGPT Model Route bills against. One `CodexAuth` Durable Object owns it; only access tokens leave that object.
_Avoid_: OpenAI API key, per-user login

**Workspace Fingerprint**:
An identifier for the source state in an Execution Workspace. A Tool Observation such as a test result remains current only while this fingerprint is unchanged.
_Avoid_: Latest commit, sandbox ID

**Execution Workspace**:
The isolated filesystem owned by one Agent Conversation and available to its Submissions, containing one or more checked-out repositories.
_Avoid_: Workspace, Slack workspace, repo folder

**Working Branch**:
The Git branch owned by an Agent Conversation, used for durable code recovery and ultimately as the source of its pull request.
_Avoid_: Session branch, sandbox branch

**Code Checkpoint**:
A durable Git commit pushed to the Working Branch at a safe recovery boundary. It contains source changes but excludes secrets, dependencies, ignored files, and build artifacts.
_Avoid_: Workspace snapshot, autosave

**Sandbox**:
The remote compute environment that operates on an Execution Workspace.
_Avoid_: VM, worker, agent

**Sandbox Adapter**:
The provider-neutral control-plane boundary that translates durable tool calls into operations against a remote Sandbox. Daytona container Sandboxes are the v1 provider (spec D2), behind Flue's `SandboxFactory` contract.
_Avoid_: Agent loop, sandbox provider, AWS client

**Sandbox Handle**:
The opaque provider session identity stored on an Agent Conversation and reused across healthy Sandbox Leases. It may be replaced without changing the Agent Conversation or Execution Workspace identity.
_Avoid_: Slack thread ID, conversation ID, permanent sandbox

**Credential Proxy**:
A trusted in-process integration boundary that authorizes named operations from conversation-owned context and acts with the GitHub App credential. Worker-side read and trusted-write tokens never enter a Sandbox. The bounded exception is checkpoint push: one fresh, repository-scoped `contents:write` token enters one Sandbox process, is confirmed against the remote ref, and is immediately revoked. It does not front remote MCP servers.
_Avoid_: Open proxy, credential vending service, universal API gateway, Integration Catalog

**Integration Catalog**:
The deploy-time list of remote MCP servers a Slack Agent Deployment mounts on the Coworker. Each entry names a server URL, deployment secret, authentication scheme, and optional fixed tool allowlist.
_Avoid_: Tool marketplace, plugin registry, Credential Proxy

**MCP Connection**:
A Flue-declared remote MCP server whose discovered or explicitly allowlisted tools the model may call. Authentication is deployment-scoped material held in Worker secrets, not a Sandbox env or per-user OAuth grant.
_Avoid_: Sandbox CLI, Credential Proxy operation, personal integration

**Sandbox Lease**:
A temporary attachment of Sandbox compute to one Agent Conversation. It is reused during active work, kept running for at most fifteen idle minutes by default, then stopped while its filesystem is retained. Starting or replacing it does not change conversation identity; no process is expected to survive a stop.
_Avoid_: Sandbox ownership, permanent VM, session
