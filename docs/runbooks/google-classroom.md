# Google Classroom delivery

Setting up Google Classroom as a delivery surface for LORB learning objects, and the one identity
decision that has to be got right before anyone connects an account.

A teacher drafts content in an assistant session, it lands in the LORB catalogue, and they assign it
to a course they teach in Google Classroom. Learners open the coursework, arrive at LORB's ordinary
launch URL, and sign in as they always do.

| Part | What it covers | Blast radius |
| --- | --- | --- |
| [Part A](#part-a--federate-google-into-the-identity-provider) | Google as a connection inside the existing provider | Every learner's evidence history |
| [Part B](#part-b--the-google-cloud-project) | OAuth client, scopes, verification | The Classroom feature only |
| [Part C](#part-c--platform-configuration) | Runtime API variables and the token encryption key | The Classroom feature only |
| [Part D](#part-d--what-a-teacher-does) | The teacher-facing steps, in order | One class at a time |

Part A is the one that cannot be undone cheaply. Do it first, and do not let anyone connect an
account until it is settled.

## Part A — Federate Google into the identity provider

**This is the decision the whole feature rests on.** Google must be added as a *federated connection
inside the identity provider LORB already uses*, never as a second issuer of its own.

LORB derives every learner pseudonym as `HMAC(tenantSecret, issuer|subject|purpose)`, where `issuer`
is the single configured `OIDC_ISSUER`. That is why:

- **Federated.** The identity provider keeps issuing its own `iss` and its own stable `sub` for a
  learner who signed in through Google. The issuer string LORB sees never changes, so a
  Google-signed-in learner derives the pseudonym they have always had, and their Classroom work joins
  the rest of their record.
- **A second issuer.** Google's `iss` reaches LORB directly, every pseudonym changes, and every
  learner's history forks on the day it is switched on. Nothing joins up again, and there is no
  migration back: the old pseudonyms cannot be recomputed from the new identities.

In Auth0 (see [auth0-provisioning](auth0-provisioning.md) for the tenant this deployment uses):

1. **Authentication → Social → Create Connection → Google**.
2. Supply the Google client id and secret from [Part B](#part-b--the-google-cloud-project). A
   connection using Auth0's development keys will not carry the Classroom scopes.
3. Enable the connection for the applications learners sign in through — the learner portal, and any
   other application in the same tenant that learners use.
4. Leave `OIDC_ISSUER` on the Runtime API **unchanged**. If a step in some other runbook tells you to
   point it at Google, that step is wrong; stop and re-read this part.

### The platform now refuses to get this wrong

Two guards exist so this is not left to whoever reads this page.

**`OIDC_ISSUER` cannot be set to Google.** Configuration refuses it in every environment, with a
message pointing here. A deployment configured that way fails to start.

**A changed issuer or tenant secret is detected and refused.** A production deployment records a
fingerprint of the two pseudonym inputs together, in `pseudonym_derivation`, and compares it on every
start. If either has changed, the service refuses to start and names the recorded issuer and the
configured one. See [key-rotation](key-rotation.md#identity-issuer).

So the failure mode this part exists to prevent is now a service that will not boot, rather than
learners' records quietly forking. Neither guard recovers anything — nothing does — they just make it
impossible to find out too late.

### Confirm before going further

1. **Check what the deployment recorded.** Against the Runtime API's database:

   ```sql
   select issuer, recorded_at, acknowledged_at from pseudonym_derivation;
   ```

   The `issuer` must be the deployment's own identity provider, not Google. An empty table means
   nothing has been recorded yet; the next start records whatever is configured, so check
   `OIDC_ISSUER` by hand first.

2. **Sign a test learner in through Google** and confirm that
   `GET /api/v1/admin/classes/:classId/results` still attributes their earlier work.

3. **Confirm the service restarted cleanly.** A refusal naming two different issuers means Google is
   being seen as a second issuer. Stop: put `OIDC_ISSUER` back and nothing is lost. Do not
   acknowledge the change to get past it — the acknowledgement exists for a planned migration that
   accepts losing every learner's history, which is not what this part is for.

## Part B — The Google Cloud project

1. **Create or choose a project** in the Google Cloud console. One project per LORB deployment keeps
   a staging consent screen from naming production.
2. **Enable the Google Classroom API** under *APIs & Services → Library*.
3. **Configure the OAuth consent screen**. Internal is enough when every teacher is in the same
   Google Workspace; External needs verification before teachers outside it can consent.
4. **Add exactly these scopes.** The platform asks for no others, and the enforcement suite pins the
   list:

   | Scope | What it is for |
   | --- | --- |
   | `classroom.courses.readonly` | Reading the teacher's course list for the picker |
   | `classroom.coursework.students` | Creating the coursework and writing marks back |
   | `classroom.rosters.readonly` | Reading the course roster to match it to a LORB class |
   | `classroom.profile.emails` | Proposing a roster match; the address is never stored |

5. **Create an OAuth client** of type *Web application*. Register the redirect URI
   byte-for-byte as `https://<runtime-api-host>/api/v1/admin/classroom/oauth/callback`. Google
   compares it exactly; a trailing slash is a different URI.
6. Keep the client id and secret for Part C, and use the same pair in Part A.

## Part C — Platform configuration

Set these on the Runtime API. The feature stays off until all three are present, and a deployment
that sets the client without the key **fails to start** rather than storing refresh tokens it cannot
protect.

| Variable | Value |
| --- | --- |
| `GOOGLE_CLASSROOM_CLIENT_ID` | From Part B |
| `GOOGLE_CLASSROOM_CLIENT_SECRET` | From Part B |
| `GOOGLE_CLASSROOM_TOKEN_KEYS` | `k1:<base64 of 32 random bytes>` |
| `GOOGLE_CLASSROOM_REDIRECT_URI` | Only if it differs from the default built from `RUNTIME_PUBLIC_ISSUER` |
| `LEARNER_PORTAL_URL` | Where learners reach the portal; the coursework link is built from it |

Generate a key with:

```
openssl rand -base64 32
```

`LEARNER_PORTAL_URL` must be https in production. The coursework link is published into a course feed
that learners and parents can see, under the school's name.

Then apply the migration, which adds the Classroom tables:

```
pnpm db:setup
```

On Railway this belongs in the service's pre-deploy command, so the tables exist before the new code
serves a request. See [deployment](deployment.md).

### Rotating the token encryption key

Keys are a comma-separated list, newest first. Add the new key in front of the old one:

```
GOOGLE_CLASSROOM_TOKEN_KEYS=k2:<new base64>,k1:<old base64>
```

New authorisations are sealed under `k2`; existing rows still open under `k1`. Leave both in place
until every row's `key_id` reads `k2`, then drop `k1`:

```sql
select key_id, count(*) from google_credential where revoked_at is null group by key_id;
```

A row whose key has been removed is reported to the teacher as needing to be granted again — it is
not silently broken — but removing a key that is still in use makes every one of those teachers
reconnect, so check the query first.

## Part D — What a teacher does

In the teacher workspace, open a class and choose the **Google Classroom** tab. The steps appear in
order and each becomes available only once the previous one is done.

1. **Connect Google.** A popup carries Google's consent screen. The platform asks for offline access
   and re-prompts for consent, because Google issues a long-lived authorisation only when it
   re-prompts. Declining a scope is allowed and the panel says what will not work.
2. **Choose the course.** Only courses the teacher *teaches* are listed. A course already linked to
   another class is shown as taken rather than offered.
3. **Match the roster.** The platform proposes matches by comparing each Google address to the
   learners' identifiers, and the teacher confirms them. The proposal is deliberately weak: two
   learners can share an address local part across domains. Nothing is stored until it is confirmed,
   and this step is what makes marks write-back possible.
4. **Post the work.** Choose a published activity and a points total. The link posted into the course
   is the activity's ordinary address with no sign-in built into it. An activity posted without a
   points total cannot have marks written back to it, and the panel says so.

## What this does and does not do

- **The coursework link carries no credential.** A course feed is readable by everyone in the course,
  so a per-learner token posted into it would be a bearer credential handed to the class. Learners
  are identified by their own sign-in.
- **Learner identity comes from the LORB class, never from Google's roster.** `learner_ref` is the
  identifier the identity provider issues, and it is the only value that derives the right pseudonym.
- **No row pairs a learner's identifier with their pseudonym.** The Google-to-LORB roster match holds
  two platform identifiers; a pseudonym is recomputed for the length of one request when a mark is
  written and is never stored beside either. See `004_roster.sql` and `018_google_classroom.sql`.
- **A teacher's Google authorisation is the only recoverable secret LORB stores.** Everything else is
  a one-way hash. It is held under AES-256-GCM with a key that lives only in the environment, so a
  database backup on its own decrypts nothing.
- **Disconnecting withdraws the grant at Google**, then overwrites the stored ciphertext. The row
  survives as the record that the grant existed between two dates.
- **Unlinking a course leaves coursework already posted in place.** It is the teacher's, in their
  course, and this platform does not reach into it.

## When something is wrong

| What the teacher sees | What it means | What to do |
| --- | --- | --- |
| "Google Classroom is not set up on this deployment" | `GOOGLE_CLASSROOM_*` is unset | Part C |
| "Google has stopped accepting the earlier permission" | The teacher revoked access in their Google account, or the grant expired | They connect again |
| "This deployment can no longer read the stored Google permission" | A key was removed from `GOOGLE_CLASSROOM_TOKEN_KEYS` while rows still used it | Put the key back, or have those teachers reconnect |
| "Google did not grant one of the permissions this needs" | A scope was declined at the consent screen | Connect again and accept all of them |
| "That course is already linked to another class" | One course, one class | Unlink it from the other class first |
| "Match the Google Classroom roster to this class" | Step 3 was skipped | Step 3 |
| "There is nothing for a mark to be out of" | The work was posted with no points total | Post it again with a total |
| Learners' earlier work has disappeared | Google is being seen as a second issuer | Stop. [Part A](#part-a--federate-google-into-the-identity-provider) |

The last row is the serious one. Every other failure here is recoverable by repeating a step.
