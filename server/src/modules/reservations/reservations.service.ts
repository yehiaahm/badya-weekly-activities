import { nowIn, toLocalDateTime } from '../../../../shared/dates.ts';
import { formatDeadline, formatFullDate, formatTimeRange } from '../../../../shared/format.ts';
import { RESERVATION_BLOCKERS } from '../../../../shared/status.ts';
import type {
  ActivityDTO,
  ActivityReservationsResponse,
  AdminReservationDTO,
  MyReservationDTO,
  PendingReservationDTO,
  ReservationConfirmationDTO,
} from '../../../../shared/types.ts';
import { studentDetailsSchema, type StudentDetails } from '../../../../shared/validation.ts';
import { localNow, timestamp, type AppContext } from '../../context.ts';
import { isUniqueViolation } from '../../db/database.ts';
import { AppError, badRequest, conflict, notFound, parse } from '../../lib/errors.ts';
import { randomToken, reservationCode, safeEqual, sha256, sixDigitCode } from '../../lib/security.ts';
import { csvFilename, textCell, toCsv } from '../../lib/csv.ts';
import { buildXlsx } from '../../lib/xlsx.ts';
import { toActivityDTO, toAdminActivityDTO } from '../activities/activities.mapper.ts';
import { ActivityRepository } from '../activities/activities.repository.ts';
import type { ActivityRow } from '../activities/activities.repository.ts';
import { RosterService } from '../students/roster.service.ts';
import type { StudentRow } from '../students/students.repository.ts';
import { StudentService } from '../students/students.service.ts';
import { RECORD_HEADERS, toRecord } from './reservation-records.ts';
import { ReservationRepository, type ReservationRow } from './reservations.repository.ts';
import { SheetSync } from './sheet-sync.ts';

export type ReserveOptions =
  /** `notify: false` skips the confirmation email (the student already got the PIN email for this booking). */
  | { actor: 'student'; signedInStudentId: number | null; notify?: boolean }
  | { actor: 'admin'; adminUserId: number; overrideDeadline: boolean };

/** How long an emailed booking PIN stays valid, wrong guesses allowed per PIN, and new PINs per booking. */
export const PIN_TTL_MINUTES = 15;
const MAX_PIN_ATTEMPTS = 5;
const MAX_PIN_RESENDS = 3;

export type StudentReserveResult =
  | { kind: 'confirmed'; confirmation: ReservationConfirmationDTO }
  | { kind: 'pending'; pending: PendingReservationDTO };

interface PendingRow {
  id: number;
  token_hash: string;
  activity_id: number;
  email: string;
  details: string;
  code_hash: string;
  attempts: number;
  resends: number;
  expires_at: string;
  consumed_at: string | null;
}

function summary(row: ReservationRow) {
  return {
    id: row.id,
    code: row.code,
    status: row.reservation_status,
    createdAt: row.created_at,
    cancelledAt: row.cancelled_at,
  };
}

export class ReservationService {
  private readonly ctx: AppContext;
  private readonly repo: ReservationRepository;
  private readonly activities: ActivityRepository;
  private readonly students: StudentService;
  readonly roster: RosterService;
  /** Queue + sender that keeps the Google Sheet in step with reservations. */
  readonly sheet: SheetSync;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
    this.repo = new ReservationRepository(ctx.db);
    this.sheet = new SheetSync(ctx, this.repo);
    this.activities = new ActivityRepository(ctx.db);
    this.students = new StudentService(ctx);
    this.roster = new RosterService(ctx);
  }

  /**
   * Books a seat. Every business rule is enforced here, on the server, inside
   * one write transaction — the UI state and the URL are never trusted:
   *   • drafts are invisible to students; cancelled/completed activities refuse bookings
   *   • one active reservation per student per activity (also a unique index)
   *   • the working-day registration deadline (admins may override it explicitly)
   *   • capacity is never exceeded (not even by admins)
   */
  reserve(activityId: number, input: unknown, options: ReserveOptions): ReservationConfirmationDTO {
    const details = parse(studentDetailsSchema(this.ctx.config.emailDomains), input);
    const isAdmin = options.actor === 'admin';

    const { reservationId, student } = this.ctx.db.transaction(() => {
      const { activity, status } = this.openActivity(activityId, isAdmin);
      const student = this.students.resolveForReservation(details, isAdmin ? null : options.signedInStudentId);
      this.assertSeat(activity, status, student.id, isAdmin, isAdmin && options.overrideDeadline);

      try {
        const reservationId = this.repo.insert({
          code: this.uniqueCode(),
          activityId,
          studentId: student.id,
          source: options.actor,
          createdBy: isAdmin ? options.adminUserId : student.user_id,
          now: timestamp(this.ctx),
        });
        this.sheet.enqueue(reservationId);
        return { reservationId, student };
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict('ALREADY_REGISTERED', 'You are already registered for this activity.');
        throw error;
      }
    });

    this.ctx.background(this.sheet.flush());
    const reservation = this.repo.findById(reservationId)!;
    const activity = toActivityDTO(this.activities.findById(activityId)!, localNow(this.ctx));
    if (options.actor === 'admin' || options.notify !== false) this.sendConfirmation(student, activity, reservation.code);

    return {
      reservation: summary(reservation),
      activity,
      student: { name: student.name, studentId: student.student_id, email: student.email },
    };
  }

  // ------------------------------------------------------ student + email PIN

  /**
   * A student's booking form. The Student ID ↔ email pair is checked against the university
   * list first. Then, unless the student already proved their email (signed in to "My Reservations")
   * or the PIN step is switched off, every booking rule is checked and a 6-digit PIN is emailed:
   * the seat is only reserved once the student types it in (`confirmPin`).
   */
  async requestReservation(activityId: number, input: unknown, signedInStudentId: number | null): Promise<StudentReserveResult> {
    const details = parse(studentDetailsSchema(this.ctx.config.emailDomains), input);
    this.roster.assertMatches(details.studentId, details.email);

    if (!this.ctx.config.reservationEmailPin || signedInStudentId !== null) {
      return { kind: 'confirmed', confirmation: this.reserve(activityId, details, { actor: 'student', signedInStudentId }) };
    }

    // Same checks as reserve(), without writing anything, so no PIN is sent for a booking that can't happen.
    const { activity, status } = this.openActivity(activityId, false);
    const existing = this.students.matchExisting(details, null);
    this.assertSeat(activity, status, existing?.id ?? null, false, false);

    const requestId = randomToken();
    const tokenHash = sha256(requestId);
    const code = sixDigitCode();
    const now = this.ctx.clock.now();
    const expiresAt = new Date(now.getTime() + PIN_TTL_MINUTES * 60_000).toISOString();
    this.ctx.db.transaction(() => {
      // Only the newest PIN for this student and activity works.
      this.ctx.db.run(
        'UPDATE pending_reservations SET consumed_at = ? WHERE email = ? AND activity_id = ? AND consumed_at IS NULL',
        [now.toISOString(), details.email, activityId],
      );
      this.ctx.db.run(
        `INSERT INTO pending_reservations (token_hash, activity_id, email, details, code_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [tokenHash, activityId, details.email, JSON.stringify(details), sha256(`${tokenHash}:${code}`), expiresAt, now.toISOString()],
      );
    });

    await this.sendPin(details, toActivityDTO(activity, localNow(this.ctx)), code);
    return { kind: 'pending', pending: this.pendingDTO(requestId, details.email, expiresAt, code) };
  }

  /** Turns a pending booking into a reservation once the emailed PIN is typed in correctly. */
  confirmPin(requestId: string, code: string): ReservationConfirmationDTO {
    const row = this.pendingRow(requestId);
    if (row.attempts >= MAX_PIN_ATTEMPTS) {
      throw badRequest('Too many incorrect attempts. Send a new PIN to your email.', { code: 'Too many attempts' }, 'CODE_LOCKED');
    }
    if (!safeEqual(row.code_hash, sha256(`${row.token_hash}:${code}`))) {
      this.ctx.db.run('UPDATE pending_reservations SET attempts = attempts + 1 WHERE id = ?', [row.id]);
      const left = MAX_PIN_ATTEMPTS - row.attempts - 1;
      throw badRequest(
        left > 0
          ? `That PIN is not correct. ${left} attempt${left === 1 ? '' : 's'} left.`
          : 'That PIN is not correct. Send a new PIN to your email.',
        { code: 'Incorrect PIN' },
        left > 0 ? 'CODE_INVALID' : 'CODE_LOCKED',
      );
    }
    this.ctx.db.run('UPDATE pending_reservations SET consumed_at = ? WHERE id = ?', [timestamp(this.ctx), row.id]);
    const details = JSON.parse(row.details) as StudentDetails;
    // Every rule (seats, deadline, duplicates) is checked again: time has passed since the PIN was sent.
    return this.reserve(row.activity_id, details, { actor: 'student', signedInStudentId: null, notify: false });
  }

  /** Emails a fresh PIN for the same booking (the old one stops working). */
  async resendPin(requestId: string): Promise<PendingReservationDTO> {
    const row = this.pendingRow(requestId, { allowExpired: true });
    if (row.resends >= MAX_PIN_RESENDS) {
      throw badRequest('Too many PINs requested for this booking. Please fill in the form again.', undefined, 'PIN_RESEND_LIMIT');
    }
    const activity = this.activities.findById(row.activity_id);
    if (!activity) throw notFound('Activity not found.', 'ACTIVITY_NOT_FOUND');
    const code = sixDigitCode();
    const expiresAt = new Date(this.ctx.clock.now().getTime() + PIN_TTL_MINUTES * 60_000).toISOString();
    this.ctx.db.run(
      'UPDATE pending_reservations SET code_hash = ?, attempts = 0, resends = resends + 1, expires_at = ? WHERE id = ?',
      [sha256(`${row.token_hash}:${code}`), expiresAt, row.id],
    );
    await this.sendPin(JSON.parse(row.details) as StudentDetails, toActivityDTO(activity, localNow(this.ctx)), code);
    return this.pendingDTO(requestId, row.email, expiresAt, code);
  }

  /** Students may cancel their own reservation until the activity starts. */
  cancelByStudent(reservationId: number, studentId: number): void {
    this.ctx.db.transaction(() => {
      const reservation = this.repo.findById(reservationId);
      // Someone else's reservation is reported as "not found" so IDs can't be probed.
      if (!reservation || reservation.student_id !== studentId) throw notFound('Reservation not found.');
      if (reservation.reservation_status === 'cancelled') throw conflict('ALREADY_CANCELLED', 'This reservation is already cancelled.');
      const activity = this.activities.findById(reservation.activity_id)!;
      if (localNow(this.ctx) >= toLocalDateTime(activity.date, activity.start_time)) {
        throw conflict('CANCELLATION_CLOSED', 'This activity has already started, so the reservation can no longer be cancelled.');
      }
      this.cancel(reservation, 'student');
    });
    this.ctx.background(this.sheet.flush());
  }

  cancelByAdmin(reservationId: number): void {
    this.ctx.db.transaction(() => {
      const reservation = this.repo.findById(reservationId);
      if (!reservation) throw notFound('Reservation not found.');
      if (reservation.reservation_status === 'cancelled') throw conflict('ALREADY_CANCELLED', 'This reservation is already cancelled.');
      this.cancel(reservation, 'admin');
    });
    this.ctx.background(this.sheet.flush());
  }

  listForActivity(activityId: number): ActivityReservationsResponse {
    const row = this.activities.findById(activityId);
    if (!row) throw notFound('Activity not found.', 'ACTIVITY_NOT_FOUND');
    const reservations: AdminReservationDTO[] = this.repo.listForActivity(activityId).map((r) => ({
      ...summary(r),
      source: r.source,
      attendance: r.reservation_status === 'confirmed' ? r.attendance_status : null,
      student: {
        id: r.student_id,
        name: r.student_name,
        studentId: r.university_id,
        major: r.major,
        academicLevel: r.academic_level,
        phone: r.phone,
        email: r.email,
      },
    }));
    return { activity: toAdminActivityDTO(row, localNow(this.ctx)), reservations };
  }

  listForStudent(studentId: number): MyReservationDTO[] {
    const now = localNow(this.ctx);
    return this.repo.listForStudent(studentId).map((r) => {
      const activity: ActivityDTO = toActivityDTO(this.activities.findById(r.activity_id)!, now);
      const upcoming = now < toLocalDateTime(activity.date, activity.startTime);
      return {
        ...summary(r),
        activity,
        attendance: r.attendance_status,
        canCancel: r.reservation_status === 'confirmed' && upcoming && activity.status !== 'cancelled',
      };
    });
  }

  exportCsv(activityId: number): { filename: string; csv: string } {
    const { activity, reservations } = this.listForActivity(activityId);
    const tz = this.ctx.config.timeZone;
    const csv = toCsv(
      ['Name', 'Student ID', 'Major', 'Level', 'Phone', 'Email', 'Status', 'Reservation ID', 'Registered At', 'Attendance'],
      reservations.map((r) => [
        r.student.name,
        textCell(r.student.studentId),
        r.student.major,
        r.student.academicLevel,
        textCell(r.student.phone),
        r.student.email,
        r.status === 'confirmed' ? 'Confirmed' : 'Cancelled',
        r.code,
        nowIn(tz, new Date(r.createdAt)).replace('T', ' '),
        r.attendance ? (r.attendance === 'present' ? 'Present' : 'Absent') : '',
      ]),
    );
    return { filename: csvFilename(activity.name, activity.date, 'registrations'), csv };
  }

  /** Every reservation of every activity (cancelled ones included) as an Excel workbook. */
  exportAllXlsx(): { filename: string; data: Uint8Array } {
    const tz = this.ctx.config.timeZone;
    const rows = this.repo.listDetailed().map((row) => toRecord(row, tz));
    const stamp = nowIn(tz, this.ctx.clock.now()).slice(0, 10);
    return { filename: `reservations-${stamp}.xlsx`, data: buildXlsx('Reservations', [...RECORD_HEADERS], rows) };
  }

  // ---------------------------------------------------------------- helpers

  private cancel(reservation: ReservationRow, by: 'student' | 'admin') {
    this.repo.cancel(reservation.id, by, timestamp(this.ctx));
    this.sheet.enqueue(reservation.id);
    // Attendance only exists for confirmed reservations.
    this.ctx.db.run('DELETE FROM attendance WHERE activity_id = ? AND student_id = ?', [
      reservation.activity_id,
      reservation.student_id,
    ]);
  }

  /** The activity, if it can be booked at all (drafts only by staff). */
  private openActivity(activityId: number, isAdmin: boolean): { activity: ActivityRow; status: ActivityDTO['status'] } {
    const activity = this.activities.findById(activityId);
    if (!activity || (activity.status === 'draft' && !isAdmin)) {
      throw notFound('Activity not found.', 'ACTIVITY_NOT_FOUND');
    }
    const status = toActivityDTO(activity, localNow(this.ctx)).status;
    if (status === 'draft') throw conflict('ACTIVITY_NOT_PUBLISHED', 'Publish this activity before registering students.');
    if (status === 'cancelled') throw conflict(RESERVATION_BLOCKERS.cancelled.code, RESERVATION_BLOCKERS.cancelled.message);
    if (status === 'completed') throw conflict(RESERVATION_BLOCKERS.completed.code, RESERVATION_BLOCKERS.completed.message);
    return { activity, status };
  }

  /** Duplicate booking, deadline and capacity. `studentId` is null for a student with no record yet. */
  private assertSeat(
    activity: ActivityRow,
    status: ActivityDTO['status'],
    studentId: number | null,
    isAdmin: boolean,
    overrideDeadline: boolean,
  ) {
    if (studentId !== null && this.repo.findActive(activity.id, studentId)) {
      throw conflict(
        'ALREADY_REGISTERED',
        isAdmin ? 'This student is already registered for this activity.' : 'You are already registered for this activity.',
      );
    }
    if (status === 'registration_closed' && !overrideDeadline) {
      throw conflict(
        'REGISTRATION_CLOSED',
        activity.status === 'registration_closed'
          ? 'Registration Closed: registration for this activity has been closed.'
          : `Registration Closed: registration ended ${formatDeadline(activity.registration_deadline)}.`,
      );
    }
    if (this.repo.countConfirmed(activity.id) >= activity.capacity) {
      throw conflict('FULLY_BOOKED', `Fully Booked: all ${activity.capacity} seats are taken.`);
    }
  }

  private pendingDTO(requestId: string, email: string, expiresAt: string, code: string): PendingReservationDTO {
    return {
      verification: { requestId, email, expiresAt, ...(this.ctx.config.exposeDevCodes ? { devCode: code } : {}) },
    };
  }

  private pendingRow(requestId: string, options: { allowExpired?: boolean } = {}): PendingRow {
    const row = this.ctx.db.get<PendingRow>('SELECT * FROM pending_reservations WHERE token_hash = ?', [sha256(requestId)]);
    if (!row || row.consumed_at) {
      throw badRequest('This booking request is no longer valid. Please fill in the form again.', undefined, 'PIN_REQUEST_INVALID');
    }
    if (!options.allowExpired && row.expires_at <= timestamp(this.ctx)) {
      throw badRequest('This PIN has expired. Send a new PIN to your email.', { code: 'PIN expired' }, 'CODE_EXPIRED');
    }
    return row;
  }

  private async sendPin(details: StudentDetails, activity: ActivityDTO, code: string): Promise<void> {
    const text = [
      `Hi ${details.fullName},`,
      '',
      'To confirm your reservation, enter this PIN on the booking page:',
      '',
      `        ${code}`,
      '',
      `Activity:   ${activity.name}`,
      `Date:       ${formatFullDate(activity.date)}`,
      `Time:       ${formatTimeRange(activity.startTime, activity.endTime)}`,
      `Location:   ${activity.location}`,
      '',
      `The PIN expires in ${PIN_TTL_MINUTES} minutes. Your seat is NOT reserved until you enter it.`,
      "If you didn't try to book this activity, you can ignore this email.",
      '',
      'SAC Sports Hub – Sports Office',
    ].join('\n');
    try {
      await this.ctx.mailer.send({ to: details.email, subject: `Your booking PIN: ${code} – ${activity.name}`, text });
    } catch (error) {
      this.ctx.log.error('Failed to send booking PIN', { error: String(error) });
      throw new AppError(502, 'EMAIL_FAILED', "We couldn't send the PIN email right now. Please try again in a few minutes.");
    }
  }

  private uniqueCode(): string {
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = reservationCode();
      if (!this.repo.codeExists(code)) return code;
    }
    throw new Error('Could not generate a unique reservation code');
  }

  private sendConfirmation(student: StudentRow, activity: ActivityDTO, code: string) {
    const text = [
      `Hi ${student.name},`,
      '',
      'Your spot is reserved. See you there!',
      '',
      `Activity:        ${activity.name}`,
      `Date:            ${formatFullDate(activity.date)}`,
      `Time:            ${formatTimeRange(activity.startTime, activity.endTime)}`,
      `Location:        ${activity.location}`,
      `Reservation ID:  ${code}`,
      '',
      'Please arrive a few minutes early and have your Reservation ID ready.',
      `Can't make it? Cancel from "My Reservations" before the activity starts so another student can take your seat.`,
      '',
      'SAC Sports Hub – Sports Office',
    ].join('\n');
    this.ctx.mailer
      .send({ to: student.email, subject: `Reservation Confirmed – ${activity.name}, ${formatFullDate(activity.date)}`, text })
      .catch((error: unknown) => this.ctx.log.error('Failed to send reservation confirmation', { error: String(error) }));
  }
}
