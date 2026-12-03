// SQL migrations bundled into the worker (wrangler "Text" rule for *.sql).
// Add every new file from server/src/db/migrations here — server/test/worker-migrations.test.ts fails if one is missing.
import type { Migration } from '../server/src/db/apply-migrations.ts';
import initialSchema from '../server/src/db/migrations/001_initial_schema.sql';
import sheetOutbox from '../server/src/db/migrations/002_sheet_outbox.sql';
import emailPinAndRoster from '../server/src/db/migrations/003_email_pin_and_roster.sql';
import clearAllActivities from '../server/src/db/migrations/004_clear_all_activities.sql';

export const MIGRATIONS: Migration[] = [
  { version: '001_initial_schema', sql: initialSchema },
  { version: '002_sheet_outbox', sql: sheetOutbox },
  { version: '003_email_pin_and_roster', sql: emailPinAndRoster },
  { version: '004_clear_all_activities', sql: clearAllActivities },
];
