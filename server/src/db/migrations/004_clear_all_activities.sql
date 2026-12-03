-- One-time reset: start over with no activities.
-- Removes every activity and everything that hangs off one (reservations,
-- attendance, bookings waiting for their email PIN, queued Google Sheet updates).
-- Kept: admin account, student accounts, the university student list.
-- Rows already written to the Google Sheet are not touched.

DELETE FROM sheet_outbox;
DELETE FROM pending_reservations;
DELETE FROM attendance;
DELETE FROM reservations;
DELETE FROM activities;
