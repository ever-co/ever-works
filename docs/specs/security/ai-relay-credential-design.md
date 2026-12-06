# AI relays and the human gates — marker today, credential next

Status: the marker in section 1 ships. Section 3, slice (a) is built and OFF by default
(section 4 says how to turn it on); slice (b), the relays asking for and using the token, is built
(section 5) and does nothing until the flag is on; slice (c) is not built. Nothing changes for
anyone while the flag is off.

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

## 3. A real credential (slices a and b built, flag off; c not built)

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

**Not in this slice.** The MCP server and the assistant did not request a token and still sent the
header marker (slice (b), next section, changed that). Facts slice (b) builds on: the exchange
refuses a request that carries the marker, so the relay must make its exchange call without it (a
relay that omits it can do so anyway, which is exactly why the marker is not the guard); tokens are
not individually revocable before they expire (the lifetime is minutes, and a suspended account
stops verifying at once); a rotated secret ends every outstanding token.

## 5. Slice (b): what is built

Both relays now ask for a token and use it. Nothing about the API changed; no setting was added to
either relay. Whether a token is used is decided by the API's answer to the exchange, so while
`AI_RELAY_TOKEN_EXCHANGE_ENABLED` is off the only visible difference is one extra, refused call
(then none for five minutes, below).

| Relay            | Where                                                                                   | Exchange                            |
| ---------------- | --------------------------------------------------------------------------------------- | ----------------------------------- |
| Hosted MCP       | `apps/mcp/src/api-client/relay-token-exchange.ts`, used by `api-client.service.ts`      | per-user-JWT callers only (`mcp`)   |
| In-app assistant | `apps/web/src/lib/ai/tools/generated/relay-token.ts`, used by `api-call.ts` (`callApi`) | the signed-in session (`assistant`) |

**What each does.**

1. With a session credential in hand it calls `POST /auth/relay-token` as the person, without the
   marker (the API refuses to mint for a request that carries it).
2. A `200` with an `ew_rly_…` token is cached, and every upstream call sends
   `Authorization: Bearer <relay token>` instead of the session. The marker is still sent with it.
3. A `404` (switch off), a `5xx`, a network error or a `200` without a usable token falls back to
   exactly what was sent before: the session plus the marker. The fallback is logged once per
   process at debug, never with a credential.
4. A `401` on a call that carried a relay token (secret rotated, switch turned off, expiry racing
   the call) forgets the token and repeats the call once with the session. A `401` means nothing
   ran, so the repeat cannot double an action.
5. The shared-key and stdio paths of the MCP server have no caller session and never exchange.

**When the assistant exchanges: once per session, reused until 30 s before expiry; not per tool
call and not per request.** A turn runs several tool calls, often at once, and no single request
object spans them. Per call would add a round trip to every tool call and write one audit row per
call. The cache is process-local; overlapping calls of one session share one exchange, so a turn
costs at most one, and the activity log gets about one row per ten minutes of use. The MCP server
does the same per caller.

**No new trust, no mixed identities.**

- The cache key is a SHA-256 of the session credential the token was minted from. Both relays pass
  the current caller's session in on every call (the MCP server reads it from the per-request
  caller-context frame from #3484, the assistant from the request's cookie), so a token is only
  handed back to a call holding that very session. A relay token is never reused for another
  session or another relay name.
- A token never reaches more than its session did: the API binds it to the session's user and
  classifies it as non-human, so it can read Tasks and post ordinary chat, and it cannot answer a
  parked question, an Inbox item or an escalation.
- The only state shared between people is a server fact: "the exchange is off" (five minutes) and
  "the API is unreachable or failing" (thirty seconds). It stops new exchanges and never discards a
  token already cached. One person's refusal (`401`, `403`, `422`) is remembered for that
  credential only (MCP server, five minutes), so one bad credential cannot move anyone else off the
  token. The MCP server never asks to exchange a machine credential (`ew_live_`, `ew_run_`,
  `ew_int_`, `ew_rly_`): a fleet run's `ew_run_` token goes upstream as before.
- **Signing out does not end a cached token.** A relay token is not tied to the session it came
  from: the API checks only its signature, expiry and that the account is active. While a relay
  holds one, a call that presents the same, now signed-out session (the MCP server's
  `x-ever-works-jwt`, the assistant's cookie) is still sent with the cached token, until 30 s before
  it expires: up to `AI_RELAY_TOKEN_TTL_SECONDS` (default 10 minutes, at most an hour). It is
  still a relay token: it cannot answer a gate. Suspending the account ends it at once. Binding the
  token to its session, so that sign-out ends it too, is a change to slice (a).
- The cache holds at most 500 sessions, drops each token 30 s before it expires and never keeps one
  longer than an hour. Tokens and sessions are never logged.

**Tests.** `apps/mcp/test/api-client.service.spec.ts` and `caller-identity.e2e.spec.ts` (overlapping
callers, reuse until expiry, refresh, 404 and other fallbacks, the marker on every call),
`apps/web/src/lib/ai/tools/generated/api-call.unit.spec.ts` (the same for the assistant), and
`apps/api/src/auth/relay-token/relay-token.client-flow.spec.ts` (a token from either relay reads
Tasks and posts a plain chat message and cannot answer a parked question, an Inbox item or an
escalation).

**What slice (c) removes.** Slice (b) keeps both the marker and the session fallback, so a relay
that skips the exchange still works and still carries only the advisory marker. Slice (c) makes the
token required for the relay's calls: the API stops accepting a session that carries the marker as
a relay, the `404`/failure fallback in both relays goes away (an unavailable exchange becomes an
error, not a quieter credential), and the marker stops being the only guard. Until then the
protection against a hostile holder of a session token is unchanged (section 2).
