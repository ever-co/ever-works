# AI relays and the human gates — marker today, credential next

Status: design note. The marker in section 1 ships; section 3 is not built.

## 1. What ships

Two products act with a person's own session while an AI drives them: the hosted MCP server
(per-user-JWT mode forwards the caller's session JWT upstream) and the web app's in-app assistant
(its generated tools call the API with the person's session cookie token). The API cannot tell
either from the person clicking in the app, so each marks every upstream call:

| Relay            | Header                           | Set in                                                   |
| ---------------- | -------------------------------- | -------------------------------------------------------- |
| Hosted MCP       | `x-ever-works-relay: mcp`        | `apps/mcp/src/api-client/api-client.service.ts`          |
| In-app assistant | `x-ever-works-relay: assistant`  | `apps/web/src/lib/ai/tools/generated/api-call.ts`        |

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

## 3. A real credential (not built)

The robust fix is a credential the API classifies as non-human by itself, like a fleet-run token
(`ew_run_…`, `authMethod: 'api-key'`) or an integration key.

What a distinct credential needs, and why it is more than one change:

1. **Minting.** Today the MCP server mints nothing: it forwards the caller's own JWT
   (`x-ever-works-jwt`) and does not verify it. A distinct audience or claim must be issued by the
   API (a token-exchange endpoint: session in, short-lived relay token out), not by the relay.
   Session JWTs are issued by the auth provider (`aud: 'ever-works-users'`,
   `auth-provider.service.ts`); whether the provider can mint a second audience from the same
   session was not verified here. If it cannot, the exchange endpoint signs the relay token itself.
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
