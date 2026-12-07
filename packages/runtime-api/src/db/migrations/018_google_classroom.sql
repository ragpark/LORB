-- Google Classroom as a delivery surface for LORB learning objects.
--
-- The journey this supports: a teacher drafts content in an assistant session, it lands in the LORB
-- catalogue, and the teacher then assigns it to a course they own in Google Classroom. Learners open
-- the coursework, arrive at LORB's ordinary launch URL, and sign in as they always do.
--
-- Two invariants shape every table below.
--
-- The first is from 004_roster.sql and is unchanged here: no row pairs a learner's platform
-- identifier with their LORB pseudonym. Marks are written back by recomputing the pseudonym from the
-- identifier at write time, so the pairing exists for the duration of the request that needed it and
-- is never persisted. classroom_roster_map therefore holds two platform identifiers and no
-- pseudonym, which is a mapping between two names for the same person at the same level of
-- identifiability -- not a re-identification table for pseudonymised evidence.
--
-- The second is new, and is the reason this works at all. LORB derives a learner's pseudonym from
-- `issuer|subject|purpose`, where the issuer is the single configured OIDC_ISSUER. Google must
-- therefore be reached as a *federated connection inside that existing identity provider*, never as
-- a second issuer of its own. Federated, the issuer string LORB sees never changes and a
-- Google-signed-in learner derives the pseudonym they have always had. Added as a second issuer,
-- every learner's evidence forks on the day it is switched on and no historic record joins up again.
-- Nothing in this schema can enforce that; the deployment runbook and the enforcement suite do.

-- A teacher's Google authorisation. This is the first decryptable secret LORB has ever stored: every
-- other credential in the database is a one-way hash (see 010_version_smart_links.sql), because
-- nothing needed the original back. A refresh token has to be replayed to Google, so it is stored
-- encrypted with AES-256-GCM under a key held only in the environment, and the ciphertext columns
-- are never selected by any read that serves a response body.
create table google_credential (
  -- One authorisation per administrator principal. The pseudonym is the actor identity used
  -- throughout the admin surface, so a credential is scoped exactly as that principal's other
  -- rights are, and revoking the principal strands no orphan grant.
  teacher_pseudonym text primary key,
  -- AES-256-GCM. iv and auth_tag are per-row; key_id names which environment key encrypted it so a
  -- key rotation can re-encrypt rows instead of forcing every teacher to reauthorise.
  refresh_token_ciphertext bytea not null,
  refresh_token_iv bytea not null,
  refresh_token_tag bytea not null,
  key_id text not null,
  -- The scopes Google actually granted, which can be narrower than the scopes asked for: a teacher
  -- may decline the roster scope and still grant coursework. Stored so the UI can say what will not
  -- work rather than failing at the call.
  granted_scopes text[] not null default '{}',
  -- Google's own account identifier for the authorising teacher, kept so a reauthorisation by a
  -- different Google account is detected rather than silently rebinding every linked course.
  google_subject text not null,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Set when the credential is withdrawn. The row is kept rather than deleted so an audit trail of
  -- "this teacher had Google access between these dates" survives, and the ciphertext is overwritten
  -- with empty bytes at the same moment.
  revoked_at timestamptz
);
create index google_credential_live_idx on google_credential(teacher_pseudonym) where revoked_at is null;

-- A LORB class bound to a Google Classroom course.
--
-- The binding is what makes the roster question answerable. LORB will not invent learner identities
-- from Google's roster: assignment uses the LORB class's own learner_ref values, which are the
-- identifiers the identity provider issues and therefore the ones that produce correct pseudonyms.
-- The Google course supplies the surface the coursework appears on, not the identities.
create table classroom_course_link (
  course_link_id uuid primary key,
  class_id uuid not null references class(class_id) on delete cascade,
  google_course_id text not null,
  -- Denormalised for display, so the picker and the audit trail can name the course without a live
  -- Google call. Google remains the source of truth; this is refreshed whenever the course is read.
  google_course_name text not null,
  linked_by_pseudonym text not null,
  linked_at timestamptz not null default now(),
  unlinked_at timestamptz,
  -- A class binds to at most one live course and a course to at most one live class, so an
  -- assignment never has two destinations and a mark never has two possible owners.
  unique (class_id, google_course_id)
);
create unique index classroom_course_link_one_live_class_idx on classroom_course_link(class_id) where unlinked_at is null;
create unique index classroom_course_link_one_live_course_idx on classroom_course_link(google_course_id) where unlinked_at is null;

-- Google student identifier to LORB learner_ref, within one linked course.
--
-- Needed only to write a mark back to the right student: LORB knows an attempt's pseudonym, and
-- without this there is no way to decide which Google submission that pseudonym corresponds to.
--
-- Both columns are platform identifiers. Neither is a pseudonym, and the pseudonym is not stored
-- here or anywhere alongside either of them, so this does not reconstitute the pairing that
-- 004_roster.sql exists to prevent. It is written from a teacher-confirmed match, never inferred
-- silently from an email address.
create table classroom_roster_map (
  course_link_id uuid not null references classroom_course_link(course_link_id) on delete cascade,
  google_student_id text not null,
  learner_ref text not null,
  -- Who confirmed this match, so a wrong mark can be traced to the decision that caused it.
  mapped_by_pseudonym text not null,
  mapped_at timestamptz not null default now(),
  primary key (course_link_id, google_student_id),
  -- One LORB learner per Google student and the reverse, inside a course: a duplicate either way
  -- would send one learner's mark to another learner.
  unique (course_link_id, learner_ref)
);

-- Coursework created in Google for a LORB learning object.
create table classroom_coursework (
  classroom_coursework_id uuid primary key,
  course_link_id uuid not null references classroom_course_link(course_link_id) on delete cascade,
  object_id uuid not null,
  -- The LORB assignment this coursework delivers, so marks can be matched to the cohort that was
  -- assigned rather than to whoever is in the class when the mark arrives.
  assignment_id uuid not null,
  google_coursework_id text not null,
  -- The Classroom link the coursework carries. Recorded so the enforcement suite can assert it is
  -- the object's ordinary launch URL and holds no token, and so a support question about what a
  -- learner clicked is answerable without a Google call.
  launch_url text not null,
  created_by_pseudonym text not null,
  created_at timestamptz not null default now(),
  -- The points total the coursework was created with, or null when it was created ungraded.
  -- Needed because LORB scores are scaled 0..1 and Google wants a number out of the coursework's own
  -- total, so a mark cannot be written back without knowing what it is out of. Null is a legitimate
  -- choice -- an activity that is not marked -- and marks write-back says so rather than guessing.
  max_points integer,
  -- Supplied by the caller and unique per course link, so a retried assignment returns the original
  -- coursework instead of posting a second copy into the teacher's course.
  idempotency_key text not null,
  unique (course_link_id, idempotency_key),
  unique (course_link_id, google_coursework_id)
);
create index classroom_coursework_object_idx on classroom_coursework(object_id);
create index classroom_coursework_assignment_idx on classroom_coursework(assignment_id);

-- Marks written back to Google, recorded so a repeated write is detectable and a failed one is
-- visible. Holds no pseudonym and no mark value: only that a write happened for a given student on
-- given coursework, and how it ended.
create table classroom_mark_write (
  classroom_mark_write_id uuid primary key,
  classroom_coursework_id uuid not null references classroom_coursework(classroom_coursework_id) on delete cascade,
  google_student_id text not null,
  outcome text not null check (outcome in ('WRITTEN','SKIPPED_NO_ATTEMPT','SKIPPED_NO_MAPPING','FAILED')),
  detail text not null default '',
  written_at timestamptz not null default now()
);
create index classroom_mark_write_coursework_idx on classroom_mark_write(classroom_coursework_id, written_at desc);
