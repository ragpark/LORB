-- A record of the inputs every learner pseudonym has been derived under.
--
-- computePseudonym hashes `issuer|subject|purpose` under the tenant secret, so a learner's
-- pseudonym depends on two pieces of configuration: PSEUDONYM_TENANT_SECRET and OIDC_ISSUER. Change
-- either and every learner's future pseudonym differs from their past one, every attempt and
-- statement already recorded belongs to an actor who no longer corresponds to anybody, and none of
-- it is recoverable -- because the mapping was deliberately never stored, which is the property that
-- stops this platform holding a standing re-identification table.
--
-- The secret is already treated as effectively unrotatable (see docs/runbooks/key-rotation.md). The
-- issuer was not: it sits among forty-odd ordinary variables on the service, is changed as a matter
-- of course when a surface is moved onto an identity provider, and nothing noticed. Adding Google
-- Classroom makes that worse, because the obvious-looking way to let learners sign in with Google is
-- to point OIDC_ISSUER at Google -- which is exactly the change that cannot be undone.
--
-- So the platform records what it derived under, and refuses to start when that changes. The
-- irreversible, silent outcome becomes a service that will not boot and says why.
create table pseudonym_derivation (
  -- Exactly one row, ever. The check constraint is what makes the primary key meaningful: without
  -- it, `false` would be a second legal row and the guard would read whichever it found first.
  only_row boolean primary key default true check (only_row),
  -- Stored in clear, and safe to: an issuer is a public URL that appears in every token and in the
  -- JWKS address. It is here so the refusal can name both sides -- "derived under X, configured as
  -- Y" -- which is the difference between a message an operator can act on and one they cannot.
  issuer text not null,
  -- computePseudonym over a fixed sentinel subject. It proves the pair of inputs is unchanged while
  -- revealing no more than any pseudonym already in the attempt table does, and in particular it is
  -- not a way to recover the secret.
  fingerprint text not null,
  recorded_at timestamptz not null default now(),
  -- Set when an operator deliberately accepted a change, so the audit trail distinguishes a planned
  -- migration from a mistake someone forced past.
  acknowledged_at timestamptz,
  acknowledged_from_issuer text
);
