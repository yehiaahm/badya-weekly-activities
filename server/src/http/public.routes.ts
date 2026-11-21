import { Hono } from 'hono';
import { WORKDAY_END, WORKDAY_START, WORKING_DAYS } from '../../../shared/calendar.ts';
import { ACADEMIC_LEVELS, APP_NAME, MAJOR_SUGGESTIONS } from '../../../shared/constants.ts';
import type { PublicConfig } from '../../../shared/types.ts';
import { localNow, type AppContext } from '../context.ts';
import { confirmPinSchema, resendPinSchema } from '../../../shared/validation.ts';
import { badRequest, parse, parseId, tooManyRequests } from '../lib/errors.ts';
import { enforceLimit, RateLimiter } from '../lib/rate-limit.ts';
import type { Services } from '../services.ts';
import { queryString, setSessionCookie, type AppEnv } from './middleware.ts';

export function publicRoutes(ctx: AppContext, services: Services): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  const FIFTEEN_MINUTES = 15 * 60_000;
  const reservationLimiter = new RateLimiter(20, 60_000);
  // Each booking request may send an email (MailApp allows ~100/day), so cap it per address.
  const pinEmailLimiter = new RateLimiter(6, FIFTEEN_MINUTES);
  const pinVerifyLimiter = new RateLimiter(30, FIFTEEN_MINUTES);
  const pinResendLimiter = new RateLimiter(10, FIFTEEN_MINUTES);

  router.get('/config', (c) => {
    const now = localNow(ctx);
    const body: PublicConfig = {
      appName: APP_NAME,
      timeZone: ctx.config.timeZone,
      now,
      today: now.slice(0, 10),
      workingDays: WORKING_DAYS,
      workdayStart: WORKDAY_START,
      workdayEnd: WORKDAY_END,
      registrationLeadHours: ctx.config.registrationLeadHours,
      emailDomains: ctx.config.emailDomains,
      academicLevels: ACADEMIC_LEVELS,
      majorSuggestions: MAJOR_SUGGESTIONS,
    };
    return c.json(body);
  });

  router.get('/activities', (c) => {
    const month = queryString(c.req.query('month'));
    if (!month) throw badRequest('The month query parameter is required (YYYY-MM).');
    return c.json(services.activities.listPublic(month));
  });

  router.get('/activities/:id', (c) => c.json(services.activities.getPublic(parseId(c.req.param('id')))));

  /**
   * 201 + confirmation when the seat is reserved straight away (student already signed in, or the
   * PIN step is off); 202 + verification when a PIN was emailed and must be confirmed first.
   */
  router.post('/activities/:id/reservations', async (c) => {
    enforceLimit(reservationLimiter, 'reserve', c.get('ip'));
    const body = c.get('body');
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (email && !pinEmailLimiter.hit(email)) {
      throw tooManyRequests('Too many booking attempts for this email. Try again in 15 minutes.');
    }
    const result = await services.reservations.requestReservation(
      parseId(c.req.param('id')),
      body,
      c.get('student')?.user.student?.id ?? null,
    );
    return result.kind === 'confirmed' ? c.json(result.confirmation, 201) : c.json(result.pending, 202);
  });

  /** The student types the emailed PIN: the seat is reserved, and they are signed in to "My Reservations". */
  router.post('/reservations/confirm', (c) => {
    enforceLimit(pinVerifyLimiter, 'pin-verify', c.get('ip'));
    const { requestId, code } = parse(confirmPinSchema, c.get('body'));
    const confirmation = services.reservations.confirmPin(requestId, code);
    // The PIN proved the email is theirs, so the next booking from this browser needs no PIN.
    const session = services.auth.signInStudent(confirmation.student.email);
    if (session) setSessionCookie(c, ctx.config, 'student', session);
    return c.json(confirmation, 201);
  });

  router.post('/reservations/resend-pin', async (c) => {
    enforceLimit(pinResendLimiter, 'pin-resend', c.get('ip'));
    const { requestId } = parse(resendPinSchema, c.get('body'));
    return c.json(await services.reservations.resendPin(requestId));
  });

  return router;
}
