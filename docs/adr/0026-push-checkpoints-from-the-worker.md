# Push checkpoints from the Worker

Status: accepted. Supersedes the checkpoint push in ADR 0016; the rest of that ADR holds.

The sandbox packs its commits and the Worker pushes them. No GitHub credential enters the sandbox.

## Context

ADR 0016 injected a short-lived `contents:write` token into one sandbox `git push` and accepted a bounded exposure. The model controls that sandbox as root, and the exposure is worse than the ADR assumed:

- A repo-local `url.<attacker>.insteadOf` or `pushInsteadOf` rule, or a `git` earlier on `PATH`, receives the token. All were reproduced with a dummy token.
- Per-command config overrides do not help. A longer `insteadOf` match, or an equal one read first, still wins, and nothing done to git's config affects a replaced binary.
- Revoking afterwards does not help either: the thief can use the token before the push command returns.
- `contents:write` also permits merging a pull request. Where the default branch requires no approving review, a stolen token could merge its own pull request and trigger a deploy.

## Decision

1. The sandbox runs `git pack-objects` for the commits the remote lacks and writes one pack file. It receives no credential.
2. The Worker reads the pack and speaks git's smart-HTTP `receive-pack` protocol to `https://github.com/<owner>/<repo>.git`, using the cached trusted-write token that already stays in Worker code.
3. The trusted handler derives the branch from the conversation. The caller supplies only the old and new SHAs and the pack, so a hijacked sandbox can at most change its own conversation's branch.
4. The update is conditional on the SHA the Worker read, and the sandbox must show that SHA is an ancestor of HEAD. The ancestry check guards against mistakes, not a hostile sandbox, which can lie about its own branch.
5. A pack is limited to 25 MiB, because the Durable Object holds it in memory.

## Consequences

- Commit SHAs, authors and signatures are preserved; GitHub receives the same objects `git push` would send.
- The refusal reason from GitHub, such as a ruleset or a missing `workflows` permission, now reaches the model.
- The application owns about 100 lines of git protocol code. Tests run it against real `git receive-pack`.
- Required review on the default branch remains the deployer's gate on code. This change stops the sandbox from bypassing it.

## Alternatives

- **Harden the sandbox `git push`:** config overrides, an absolute git path and a clean environment. The model is root in the sandbox, so it can defeat all of them.
- **GitHub's Git Data API:** one request per blob and tree, and commits are rewritten with new SHAs, so the local history no longer matches the remote.
- **A second sandbox that only pushes:** the same isolation with another container to create, pay for and wait on.
