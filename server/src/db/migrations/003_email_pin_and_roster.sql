-- Two checks on student bookings:
--   1. Email PIN: a booking only becomes a reservation once the student types the
--      6-digit code emailed to them, which proves the university email is theirs.
--   2. Student list: the university's official Student ID ↔ email pairs. When the
--      list has rows, a booking whose ID and email don't match it is refused.

-- Bookings waiting for their email PIN. Nothing here holds a seat; capacity and
-- the deadline are checked again when the PIN is confirmed.
CREATE TABLE pending_reservations (
  id           INTEGER PRIMARY KEY,
  token_hash   TEXT    NOT NULL UNIQUE,                -- SHA-256 of the request id held by the browser
  activity_id  INTEGER NOT NULL REFERENCES activities (id) ON DELETE CASCADE,
  email        TEXT    NOT NULL COLLATE NOCASE,
  details      TEXT    NOT NULL,                       -- JSON of the form the student submitted
  code_hash    TEXT    NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  resends      INTEGER NOT NULL DEFAULT 0,
  expires_at   TEXT    NOT NULL,
  consumed_at  TEXT,
  created_at   TEXT    NOT NULL
);

CREATE INDEX ix_pending_reservations_expires ON pending_reservations (expires_at);

-- The university's student list, replaced as a whole by each upload from the admin.
CREATE TABLE student_roster (
  student_id  TEXT NOT NULL PRIMARY KEY,               -- normalised: trimmed, upper-case
  email       TEXT NOT NULL COLLATE NOCASE,            -- normalised: trimmed, lower-case
  name        TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL
);

CREATE INDEX ix_student_roster_email ON student_roster (email);
