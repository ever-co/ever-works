# AI relays and the human gates — marker today, credential next

Status: the marker in section 1 ships. Section 3, slice (a) is built and OFF by default
(section 4 says how to turn it on); slices (b) and (c) are not built. Nothing changes for anyone
while the flag is off.

## 1. What ships

Two products act with a person's own session while an AI drives them: the hosted MCP server
(per-user-JWT mode forwards the caller's session JWT upstream) and the web app's in-app assistant
(its generated tools call the API with the person's session cookie token). The API cannot tell
either from the person clicking in the app, so each marks every upstream call:

| Relay            | Header                          | Set in                                            |
| ---------------- | ------------------------------- | ------------------------------------------------- |
| Hosted MCP       | `x-ever-works-relay: mcp`       | `apps/mcp/src/api-client/api-client.service.ts`   |
| In-app assistant | `x-ever-works-relay: assistant` | `apps/web/src/lib/ai/tools/generated/api-call.ts` |

`apps/api/src/auth/machine-principal.ts` reads it with `isAiRelayedRequest`. It is a restriction
only: seeing it can take a capability away, never grant one. Today the one capability it removes is
answering a fleet run's parked owner question through `POST /api/tasks/:id/chat`
(`answersParkedQuestion`). A person's own message in the Task page still answers.

**Why the assistant is marked rather than asked to confirm.** The assistant exposes no tool for any
other human gate: there is no approve, reject, Inbox reply or escalation-resolve tool. "A model in
the assistant never decides a gate" is therefore the existing posture, and the marker keeps
`post_task_chat` inside it. A confirmation card would have needed an extra API read before every
chat post to learn whether a question is parked, and the card would then let a model answer on the
person's behalf, which no other gate allows. A person who wants to answer from the assistant's
conversation types the answer in the Task page or the Inbox.

## 2. The gap that remains

The marker is a plain header. Anything that holds the person's session token can call the API
directly without it, so it stops a well-behaved relay, not a hostile one. It does not weaken
anything that existed before; it does not close that hole either.

## 3. A real credential (slice a built, flag off; b and c not built)

The robust fix is a credential the API classifies as non-human by itself, like a fleet-run token
(`ew_run_…`, `authMethod: 'api-key'`) or an integration key.

What a distinct credential needs, and why it is more than one change:

1. **Minting.** Today the MCP server mints nothing: it forwards the caller's own JWT
   (`x-ever-works-jwt`) and does not verify it. A distinct audience or claim must be issued by the
   API (a token-exchange endpoint: session in, short-lived relay token out), not by the relay.
   Session JWTs are issued by the auth provider (`aud: 'ever-works-users'`,
   `auth-provider.service.ts`); whether the provider can mint a second audience from the same
   session was not verified here. If it cannot, the exchange endpoint signs the relay token itself.
   (Checked for slice (a): it cannot, because the session is an opaque bearer, not a JWT; the
   API signs the relay token itself. See section 4.)
2. **Classification.** `AuthSessionGuard` would stamp `authMethod: 'mcp-relay'` (or
   `'assistant-relay'`) for such a token. `isHumanSession` already fails closed on anything other
   than `'session'`, so every human-gate route would refuse it with no further change. Routes that
   must keep working for the relay (everything that is not a gate) need the new method accepted
   wherever `authMethod` is compared today (`HumanActorGuard`, `SessionOnlyGuard`, the scope
   guards). `machinePrincipalKind` would gain a kind only if relay calls should also be refused
   the machine-principal field restrictions; that is a product decision, not a security one.
3. **Clients.** MCP clients that send a session JWT today would switch to exchanging it; the
   assistant would exchange per request or per turn. Both need a migration window in which the
   old session JWT still works and the marker stays the fallback.
4. **Revocation and audit.** The relay token carries the user id and the relay name, expires in
   minutes, and is recorded in the activity log so a person can see what their assistant or MCP
   client did.

Recommended slicing: (a) the exchange endpoint and the new `authMethod`, default off behind a
flag; (b) the MCP server and the assistant request the token; (c) enforce, drop the marker as the
only guard. Do not remove the header marker before (c).

## 4. Slice (a): what is built

**Signing: the API signs the token itself.** The session credential is an opaque bearer the auth
provider looks up per request (`AuthProviderService.authenticate`); there is no JWT to re-issue,
so the provider cannot mint a second audience from the same session. The relay token is therefore
signed in the API (`apps/api/src/auth/relay-token/relay-token.service.ts`) with HMAC-SHA256 under
a dedicated secret, `AI_RELAY_TOKEN_SECRET`. The session secret is never reused, not even as a
fallback: with no relay secret (or one shorter than 32 characters) the exchange answers 503 and no
relay token verifies. The token carries its own audience, `ever-works-relay`, and the signature
covers a fixed label as well as the payload, so a payload signed under the same secret for another
purpose does not verify.

```
ew_rly_<base64url(payload)>.<base64url(HMAC-SHA256)>
payload = { v: 1, aud: 'ever-works-relay', sub: <user id>, rel: 'mcp' | 'assistant', iat, exp, jti }
```

**Exchange.** `POST /api/auth/relay-token` with `{ "relay": "mcp" | "assistant" }`. It needs the
caller's own interactive session (`isHumanSession`): a fleet-run token, an integration key, a
personal API key, a delegated Ever ID token, an already-issued relay token and a session request
that itself carries the relay marker are all refused (403; an integration key gets its own 422
envelope). It answers `{ token, tokenType, relay, expiresAt, expiresIn }`, and writes an activity
row (`relay_token_issued`, `auth.relay_token.issued`) with the user, relay, expiry and a token id,
never the token. If that row cannot be written, no token is handed out (503).

**Classification.** `AuthSessionGuard` handles an `ew_rly_…` bearer on its own branch, before the
session provider: it verifies the token, requires the user to exist and be active, and stamps
`authMethod: 'mcp-relay'` or `'assistant-relay'` with the token's user id. Every failure (switched
off, expired, tampered, wrong audience or secret, unknown or inactive user) is the same 401, and the
bearer never falls through to the provider. No `machinePrincipalKind` was added: a relay call keeps
the field permissions a session has (the product decision stays open).

`isHumanSession` is `authMethod === 'session'`, so a relay token fails every human gate: answering
a parked question (`postChat`), approve / reject, escalation resolve, definition-of-done sign-off,
App deploy attestations and the rest. One route needed a line of its own: the Inbox reply
(`POST /api/inbox/:id/reply`) lets a personal API key answer a question, and a question's answer
resumes the run that parked it, so the route refuses a relay token (`isAiRelayPrincipal`) for every
kind, question included. Every comparison
of `authMethod` in `apps/api/src` was checked: `HumanActorGuard`, `SessionOnlyGuard`,
`IntegrationForbiddenGuard` (`@SessionCredentialOnly`) and the Ever ID controller admit only
`'session'` and so refuse it by design; the integration, delegated-read, throttler, record-visibility
and domain-event comparisons test for `'integration'` or `'ever-id-delegated'` and treat a relay
token as an ordinary user, as they treat a personal API key; the scope guards do not read
`authMethod` at all. Nothing needed to be widened.

While off, the 404 comes from a guard (`RelayTokenExchangeEnabledGuard`), so a malformed body or an
integration key gets the same 404 as a well-formed session request, not a 400 or a 422.

**Turning it on.** Both settings are read from the API's environment:

| Variable                          | Default | Meaning                                                              |
| --------------------------------- | ------- | -------------------------------------------------------------------- |
| `AI_RELAY_TOKEN_EXCHANGE_ENABLED` | off     | `true` enables the endpoint and the token branch; anything else off. |
| `AI_RELAY_TOKEN_SECRET`           | unset   | Signing secret, at least 32 characters, used for nothing else.       |
| `AI_RELAY_TOKEN_TTL_SECONDS`      | `600`   | Token lifetime; clamped to 60..3600 whatever is set.                 |

While off, the endpoint answers 404 and an `ew_rly_…` bearer is a 401 like any unknown credential.
(The global `AuthSessionGuard` runs before the controller, so a caller with no credential at all
still gets 401 first, as on every route.)

**Not in this slice.** The MCP server and the assistant do not request a token and still send the
header marker; nothing changes for them. For slice (b): the exchange refuses a request that carries
the marker, so the relay must make its exchange call without it (a relay that omits it can do so
anyway, which is exactly why the marker is not the guard); tokens are not individually revocable
before they expire (the lifetime is minutes, and a suspended account stops verifying at once); a
rotated secret ends every outstanding token.
