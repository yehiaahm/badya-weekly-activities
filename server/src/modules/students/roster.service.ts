import { z } from 'zod';
import { MAX_ROSTER_ENTRIES, normalizeRosterEmail, normalizeRosterId } from '../../../../shared/roster.ts';
import type { RosterStatusDTO } from '../../../../shared/types.ts';
import { EMAIL_RE, STUDENT_ID_RE } from '../../../../shared/validation.ts';
import { timestamp, type AppContext } from '../../context.ts';
import { badRequest, parse } from '../../lib/errors.ts';

const rosterUploadSchema = z.object({
  entries: z
    .array(
      z.object({
        studentId: z.string().transform(normalizeRosterId).pipe(z.string().regex(STUDENT_ID_RE, 'Invalid Student ID')),
        email: z.string().transform(normalizeRosterEmail).pipe(z.string().regex(EMAIL_RE, 'Invalid email')),
        name: z.string().trim().max(100).default(''),
      }),
    )
    .min(1, 'The list is empty.')
    .max(MAX_ROSTER_ENTRIES, `The list can have at most ${MAX_ROSTER_ENTRIES.toLocaleString('en')} students.`),
});

/** Message shown to a student whose Student ID and email don't match the list. It never says which one is wrong. */
export const ROSTER_MISMATCH_MESSAGE =
  "Your Student ID and university email don't match the university's records — one of them is incorrect. Please check both and try again.";

/**
 * The university's official Student ID ↔ email list. While it is empty the check is off,
 * so bookings keep working until the Sports Office uploads the list.
 */
export class RosterService {
  private readonly ctx: AppContext;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  status(): RosterStatusDTO {
    const row = this.ctx.db.get<{ total: number; imported_at: string | null }>(
      'SELECT COUNT(*) AS total, MAX(imported_at) AS imported_at FROM student_roster',
    )!;
    return { count: row.total, importedAt: row.imported_at, active: row.total > 0 };
  }

  /** Replaces the whole list in one transaction. */
  replace(input: unknown): RosterStatusDTO {
    const { entries } = parse(rosterUploadSchema, input);
    const ids = new Set<string>();
    for (const entry of entries) {
      if (ids.has(entry.studentId)) throw badRequest(`Student ID ${entry.studentId} appears more than once in the list.`);
      ids.add(entry.studentId);
    }
    const now = timestamp(this.ctx);
    this.ctx.db.transaction(() => {
      this.ctx.db.run('DELETE FROM student_roster');
      for (const entry of entries) {
        this.ctx.db.run('INSERT INTO student_roster (student_id, email, name, imported_at) VALUES (?, ?, ?, ?)', [
          entry.studentId,
          entry.email,
          entry.name,
          now,
        ]);
      }
    });
    this.ctx.log.info(`Student list replaced: ${entries.length} students`);
    return this.status();
  }

  clear(): RosterStatusDTO {
    this.ctx.db.run('DELETE FROM student_roster');
    return this.status();
  }

  /**
   * Throws when the list is in use and this Student ID + email pair is not on it
   * (wrong ID, wrong email, or a student who isn't on the list at all).
   */
  assertMatches(studentId: string, email: string): void {
    if (!this.status().active) return;
    const row = this.ctx.db.get<{ email: string }>('SELECT email FROM student_roster WHERE student_id = ?', [normalizeRosterId(studentId)]);
    if (!row || row.email.toLowerCase() !== normalizeRosterEmail(email)) {
      throw badRequest(
        ROSTER_MISMATCH_MESSAGE,
        { studentId: 'Check your Student ID', email: 'Check your university email' },
        'STUDENT_RECORD_MISMATCH',
      );
    }
  }
}
