# Key and secret rotation

Five pieces of configuration, with very different rotation stories. Read the right section.

| Material | Rotatable? | Blast radius of getting it wrong |
| --- | --- | --- |
| Descriptor signing key | Yes, with an overlap window | Every launch in flight fails to verify |
| Internal service token | Yes, with a brief dual-accept window | Assignments stop; no learner is affected |
| [Google Classroom token keys](google-classroom.md#rotating-the-token-encryption-key) | Yes, with an overlap window | Teachers reconnect Google; no learner is affected |
| Pseudonym tenant secret | Effectively no | Every historical evidence record stops resolving to its learner |
| **Identity issuer** (`OIDC_ISSUER`) | **Effectively no** | **The same: every historical evidence record stops resolving to its learner** |

The last row is the one that surprises people. `OIDC_ISSUER` does not look like key material — it is a
URL, it sits among forty-odd ordinary variables on the service, and it is changed as a matter of
course when a surface is moved onto an identity provider. It is nonetheless the second input to the
pseudonym HMAC, and changing it costs exactly what changing the secret costs.

---

## Descriptor signing key

**Rotate when:** on a schedule (annually is reasonable), or immediately on suspected exposure.

The key signs launch descriptors. The Player Shell and the Evidence API verify them against the
JWKS, resolving by the `kid` in the token header. That is what makes the overlap window possible: two
keys can be published at once, one signing and one only verifying.

### Planned rotation

Descriptor lifetime is `DESCRIPTOR_TTL_SECONDS` (600 seconds by default), so the overlap only has to
outlast that.

1. Generate the ring, with the new key active and the current one retiring:

   ```sh
   export DESCRIPTOR_KID=…                 # the current kid
   export DESCRIPTOR_PRIVATE_KEY_PEM="$(cat /path/to/current.pem)"
   pnpm keys:generate --rotate "$DESCRIPTOR_KID"
   ```

2. Set the printed JSON as `DESCRIPTOR_SIGNING_KEYS` on every replica, and remove
   `DESCRIPTOR_PRIVATE_KEY_PATH` / `DESCRIPTOR_KID` (the ring supersedes them). Roll the replicas.

3. Confirm both keys are published and the new one signs:

   ```sh
   curl -s https://runtime.lorb.example/api/v1/runtime/jwks | jq '.keys[].kid'
   # the ACTIVE key is first; both must be present
   ```

4. Wait out the descriptor lifetime plus a margin — 30 minutes is comfortable — then drop the
   `RETIRING` entry from `DESCRIPTOR_SIGNING_KEYS` and roll again.

At no point is a descriptor in a learner's browser invalidated.

### Emergency rotation (key exposed)

Skip the overlap. Set a ring containing only the new `ACTIVE` key and roll immediately. Every
descriptor issued under the old key stops verifying at once, so learners mid-activity see
`SESSION_EXPIRED` and have to relaunch. Attempt state is in the database, so nothing is lost; the
activity resumes from the state that was written.

Afterwards, check the audit trail and the launch metrics for the exposure window.

### What breaks if you get it wrong

Removing the old key too early: descriptors issued minutes ago fail verification, and every state
write and evidence post from those sessions gets 401. Symptom: a spike in
`lorb_http_requests_total{route="/api/v1/runtime/attempts/:attemptId/state",status="401"}` that
resolves on its own after the descriptor lifetime. Restore the retiring key to stop it immediately.

---

## Internal service token

**Rotate when:** on a schedule, or on suspected exposure.

`RUNTIME_INTERNAL_SERVICE_TOKEN` authenticates the agent connector to the Runtime API's internal
surface. It authorises the *service*, never a person — every route behind it derives the acting
teacher from an explicit agent-principal link — so rotating it affects assignment and quiz
registration, not any learner's access.

There is no dual-accept mode. Rotate by:

1. Generating a new value: `openssl rand -hex 32`.
2. Setting it on the Runtime API replicas and rolling them.
3. Setting the same value on the connector and rolling it.

Between steps 2 and 3 the connector's calls get 401. Keep the gap short, and do it outside teaching
hours. The Runtime API refuses to start if this token is configured to the same value as the agent
connector's own bearer token — that check exists so the two trust domains cannot silently collapse
into one.

---

## Pseudonym tenant secret

**Do not rotate this to a schedule.**

`PSEUDONYM_TENANT_SECRET` keys the HMAC that turns a learner's identifier into the pseudonymous actor
recorded on every attempt and every xAPI statement. It is not a session key: it is the identity
function for the entire evidence record.

Changing it means:

- Every learner's future pseudonym differs from their past one.
- Every attempt, assignment and statement already recorded belongs to an actor that no longer
  corresponds to anybody. Class results built by recomputing pseudonyms return nothing.
- Evidence already delivered to the learning record store keeps the old actor, so downstream reports
  split each learner into a before and an after.

None of that is recoverable without the old secret, because the mapping was deliberately never
stored — that is the property that stops the platform holding a standing re-identification table.

If the secret is genuinely compromised, this is a data-protection incident before it is an
engineering task. Involve whoever owns learner data, and plan the change as a migration with a
defined cut-over, not as a variable update. If you do proceed, keep the old secret: it is the only
way to interpret historical evidence.

---

## Identity issuer

**Do not change this to point at a different provider.**

`OIDC_ISSUER` is compared byte for byte against the `iss` claim on every token, which is what it
looks like it is for. It is also the second argument to `computePseudonym`, which derives the actor
on every attempt and every xAPI statement from `issuer|subject|purpose` under the tenant secret.

So changing it costs what changing the tenant secret costs, and for the same reason: every learner's
future pseudonym differs from their past one, everything already recorded belongs to an actor who no
longer corresponds to anybody, and the mapping was deliberately never stored, so there is nothing to
reverse it with. Read [the tenant secret section](#pseudonym-tenant-secret); all of it applies here.

Two things make this easier to get wrong than the secret:

- Nobody thinks of a URL as key material. The variable sits beside `OIDC_AUDIENCE` and
  `OIDC_ROLE_CLAIM`, which are ordinary settings, and nothing in the name distinguishes it.
- **It is the obvious-looking way to let people sign in with another provider.** "Teachers want to
  use their Google accounts" reads like "point the issuer at Google". It is not; it is the one change
  that cannot be undone.

### What to do instead

To let people sign in through another provider without renaming anybody, add that provider as a
**federated connection inside the issuer this deployment already uses**. The identity provider keeps
issuing its own `iss` and its own stable `sub`, so the issuer string LORB sees never changes and a
learner who signs in through the new provider derives the pseudonym they always had. For Google
specifically, see [google-classroom.md](google-classroom.md), Part A.

### What the platform does about it

Since `019_pseudonym_derivation.sql`, a production deployment records a fingerprint of the issuer and
the tenant secret together, in `pseudonym_derivation`. On every start it compares the configuration
against that row, and **refuses to start** when they differ, naming the recorded issuer and the
configured one.

That turns a silent, irreversible fork into a service that will not boot. It is not a safety net —
nothing recovers the old pseudonyms — it is a way of finding out before learners' evidence is written
under actors nobody can resolve.

To see what a deployment recorded:

```sql
select issuer, recorded_at, acknowledged_at, acknowledged_from_issuer from pseudonym_derivation;
```

An empty table means nothing has been recorded yet, which is the normal state for a deployment that
has not run since the migration; the next start records it.

### If the change is genuinely intended

This is a data-protection matter before it is an engineering task: involve whoever owns learner data,
and plan it as a migration with a defined cut-over. Keep the old issuer **and** the old secret — the
pair is the only way to interpret historical evidence.

When you do proceed, the refusal message carries the fingerprint to set:

```
PSEUDONYM_DERIVATION_ACKNOWLEDGED=<the fingerprint from the message>
```

It is a fingerprint rather than a flag deliberately. A `true` left behind in the environment — and it
would be left behind — would wave through every future change as well. A value only acknowledges the
one change it names, and the acceptance is recorded in the table with the issuer it came from.

---

## Learning record store credentials

`LRS_BEARER_TOKEN`, or `LRS_BASIC_USERNAME` / `LRS_BASIC_PASSWORD`. Rotating them is ordinary: set
the new value and roll the replicas. Delivery attempts made with a stale credential fail with 401,
which the forwarder treats as permanent and dead-letters — so after rotating, check for dead letters
and requeue them:

```sh
curl -s "https://runtime.lorb.example/api/v1/evidence/outbox?status=DEAD_LETTER" \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq '.items[] | {outbox_id, statement_id, last_error}'

curl -X POST "https://runtime.lorb.example/api/v1/evidence/outbox/$OUTBOX_ID/replay" \
  -H "authorization: Bearer $ADMIN_TOKEN" -H "idempotency-key: $(uuidgen)" \
  -H 'content-type: application/json' -d "{\"statement_id\":\"$STATEMENT_ID\"}"
```

Replaying is safe: the statement keeps its original UUID, which xAPI treats as the deduplication key,
so a statement that did arrive is not recorded twice.
