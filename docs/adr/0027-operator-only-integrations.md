# Operator-only integrations

Status: accepted. Amends ADR 0017.

MCP servers that can read data from other conversations are available only when a deployment operator sent the latest message.

## Context

Every prompt, reply and tool result is exported to Langfuse, and Workers traces with full content go to Honeycomb. That includes DMs and private channels. ADR 0017 gave one shared deployment credential to every conversation, and ADR 0024 lets any workspace member start one. Together they let anyone ask Yappa what other people said to it. The only limit was a sentence in the prompt.

## Decision

1. A catalog row has an `audience`: `operators` (the default) or `members`. Langfuse, Honeycomb and Cloudflare are `operators`.
2. Operators are the Slack users in `operatorIds` in `src/config.ts`, initially the Codex admins. The id comes from the verified Slack event, never from the model.
3. The check runs twice. A request from anyone else does not mount the tools. Because Flue fixes a run's tools when it starts and a later message can join that run, an interceptor also checks the latest sender on every call.
4. A run nobody sent, such as a scheduled automation, is not an operator's.

## Consequences

- Members lose Cloudflare, Honeycomb and Langfuse access. They can ask an operator to run the analysis.
- What an operator's run reads stays in that thread's context, so others in the thread can ask about it. Operators should analyze sensitive traces in a DM.
- Text injected into an operator's run can still use these tools. The gate limits who can ask, not what a hijacked model does.

## Alternatives

- **Limit traces to the current conversation:** safe for everyone, but Langfuse's MCP server takes filters from the model, so it needs a custom client, and operators lose the cross-thread debugging they use it for.
- **Check only when mounting:** a member could join an operator's run and use tools already mounted.
- **Remove the rows:** the safest choice, at the cost of the feature.
