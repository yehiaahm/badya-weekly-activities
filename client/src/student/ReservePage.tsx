import {
  ArrowLeft,
  Ban,
  CalendarDays,
  CircleAlert,
  CircleCheck,
  Clock,
  Hourglass,
  KeyRound,
  Lock,
  MapPin,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDeadline, formatFullDate, formatTimeRange } from '@shared/format.ts';
import type { ActivityDTO, PendingReservationDTO, ReservationConfirmationDTO } from '@shared/types.ts';
import { fieldErrors, studentDetailsSchema, type StudentDetailsInput } from '@shared/validation.ts';
import { ErrorState, LoadingState, SelectField, TextField } from '../components/ui.tsx';
import { ApiError } from '../lib/api.ts';
import { CategoryPill } from '../lib/categories.tsx';
import {
  isPendingReservation,
  useConfig,
  useConfirmPin,
  useMyReservations,
  usePublicActivity,
  useResendPin,
  useReserve,
  useSession,
  useStudentLogout,
} from '../lib/queries.ts';
import { readJson, removeItem, STORAGE_KEYS, writeJson } from '../lib/storage.ts';
import { browseLink } from './ActivityDetailPage.tsx';

/** The form holds plain strings; the shared schema turns them into validated details. */
type FormValues = { [K in keyof StudentDetailsInput]: string };

const EMPTY: FormValues = { fullName: '', studentId: '', major: '', academicLevel: '', phone: '', email: '' };

/** Server refusals that no change to the form can fix. */
const FINAL_CODES = new Set(['FULLY_BOOKED', 'REGISTRATION_CLOSED', 'ALREADY_REGISTERED', 'ACTIVITY_CANCELLED', 'ACTIVITY_COMPLETED', 'ACTIVITY_NOT_FOUND']);

const BLOCKER_TITLES: Record<string, string> = {
  FULLY_BOOKED: 'Fully Booked',
  REGISTRATION_CLOSED: 'Registration Closed',
  ALREADY_REGISTERED: 'You are already registered for this activity.',
  ACTIVITY_CANCELLED: 'Activity cancelled',
  ACTIVITY_COMPLETED: 'Event ended',
  IDENTITY_MISMATCH: 'Please check your details',
  STUDENT_RECORD_MISMATCH: 'Student ID or email is incorrect',
  EMAIL_FAILED: 'Email not sent',
  RATE_LIMITED: 'Too many attempts',
};

export function ReservePage() {
  const id = Number(useParams().id);
  const navigate = useNavigate();
  const activityQuery = usePublicActivity(id);
  const config = useConfig().data;
  const session = useSession();
  const profile = session.data?.student?.student ?? null;
  const mine = useMyReservations(Boolean(profile));
  const logout = useStudentLogout();
  const reserve = useReserve(id);

  const [values, setValues] = useState<FormValues>(() => ({
    ...EMPTY,
    ...(readJson<Partial<FormValues>>(STORAGE_KEYS.rememberedDetails) ?? {}),
  }));
  const [remember, setRemember] = useState(() => readJson(STORAGE_KEYS.rememberedDetails) !== null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<ApiError | null>(null);
  /** Set once the server emailed a PIN: the form is replaced by the PIN step. */
  const [verification, setVerification] = useState<PendingReservationDTO['verification'] | null>(null);

  // A verified student reserves as themselves: identity comes from their profile.
  useEffect(() => {
    if (!profile) return;
    setValues((current) => ({
      fullName: profile.name,
      studentId: profile.studentId,
      email: profile.email,
      major: current.major || profile.major,
      academicLevel: current.academicLevel || profile.academicLevel,
      phone: current.phone || profile.phone,
    }));
  }, [profile]);

  if (activityQuery.isPending) return <LoadingState label="Loading activity…" />;
  if (activityQuery.error) {
    return (
      <div className="container page">
        <ErrorState error={activityQuery.error} onRetry={() => void activityQuery.refetch()} />
      </div>
    );
  }

  const activity = activityQuery.data;
  const domains = config?.emailDomains ?? [];
  const alreadyMine = (mine.data?.reservations ?? []).some((r) => r.activity.id === activity.id && r.status === 'confirmed');
  const finalError = serverError && FINAL_CODES.has(serverError.code);

  const set = (field: keyof FormValues) => (value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors(({ [field]: _removed, ...rest }) => rest);
    if (serverError && !FINAL_CODES.has(serverError.code)) setServerError(null);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setServerError(null);
    const result = studentDetailsSchema(domains).safeParse(values);
    if (!result.success) {
      const next = fieldErrors(result.error.issues);
      setErrors(next);
      document.getElementById(`field-${Object.keys(next)[0]}`)?.focus();
      return;
    }
    reserve.mutate(result.data, {
      onSuccess: (response) => {
        if (remember) writeJson(STORAGE_KEYS.rememberedDetails, values);
        else removeItem(STORAGE_KEYS.rememberedDetails);
        if (isPendingReservation(response)) {
          setVerification(response.verification);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else finish(response);
      },
      onError: showError,
    });
  };

  const finish = (confirmation: ReservationConfirmationDTO) => {
    writeJson(STORAGE_KEYS.lastConfirmation, confirmation, 'session');
    writeJson(STORAGE_KEYS.lastEmail, confirmation.student.email, 'session');
    navigate('/reservations/confirmed', { state: confirmation, replace: true });
  };

  const showError = (error: unknown) => {
    if (error instanceof ApiError && error.code === 'VALIDATION_ERROR') setErrors(error.fields);
    else if (error instanceof ApiError) {
      // Wrong Student ID / email pair: highlight both fields, since we don't say which one is wrong.
      if (error.code === 'STUDENT_RECORD_MISMATCH') setErrors(error.fields);
      setServerError(error);
    } else setServerError(new ApiError(0, 'UNKNOWN', 'Something went wrong. Please try again.'));
  };

  return (
    <div className="container page">
      <Link to={`/activities/${activity.id}`} className="back-link">
        <ArrowLeft size={16} /> Activity details
      </Link>

      <div className="reserve-layout">
        <aside className="card card-pad stack reserve-summary">
          <div className="stack stack-sm" style={{ alignItems: 'flex-start' }}>
            <CategoryPill category={activity.category} />
            <h2>{activity.name}</h2>
          </div>
          <ul className="summary-list">
            <SummaryItem icon={CalendarDays} label="Date" value={formatFullDate(activity.date)} />
            <SummaryItem icon={Clock} label="Time" value={formatTimeRange(activity.startTime, activity.endTime)} />
            <SummaryItem icon={MapPin} label="Location" value={activity.location} />
            <SummaryItem
              icon={Users}
              label="Seats"
              value={activity.status === 'full' ? 'Fully Booked' : `${activity.availableSeats} of ${activity.capacity} available`}
            />
          </ul>
          {activity.canReserve && (
            <div className="deadline-note">
              <Hourglass size={16} />
              <span>
                Registration closes <strong>{formatDeadline(activity.registrationDeadline)}</strong>.
              </span>
            </div>
          )}
        </aside>

        <section className="card card-pad">
          {alreadyMine ? (
            <Blocker
              icon={CircleCheck}
              tone="success"
              title="You are already registered for this activity."
              body="Your reservation is confirmed. You can see or cancel it from My Reservations."
              action={
                <Link to="/my-reservations" className="btn btn-primary">
                  My Reservations
                </Link>
              }
            />
          ) : verification && !finalError ? (
            <PinStep
              activityId={activity.id}
              verification={verification}
              onVerification={setVerification}
              onConfirmed={finish}
              onBack={(error) => {
                setVerification(null);
                if (error) showError(error);
              }}
            />
          ) : !activity.canReserve ? (
            <UnavailablePanel activity={activity} />
          ) : (
            <form className="stack" onSubmit={submit} noValidate>
              <div>
                <h1>Reserve Your Spot</h1>
                <p className="muted" style={{ marginTop: 4 }}>
                  Enter your academic information. All fields are required.
                </p>
              </div>

              {profile && (
                <div className="signed-in-note">
                  <Lock size={15} />
                  <span>
                    Reserving as <strong>{profile.name}</strong> ({profile.studentId})
                  </span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => logout.mutate()}>
                    Not you? Sign out
                  </button>
                </div>
              )}

              {serverError && (
                <div className={`alert ${finalError ? 'alert-warning' : 'alert-danger'}`} role="alert">
                  <CircleAlert size={20} />
                  <div>
                    <div className="alert-title">{BLOCKER_TITLES[serverError.code] ?? 'Reservation not completed'}</div>
                    <ErrorDetail title={BLOCKER_TITLES[serverError.code]} message={serverError.message} />
                    {serverError.code === 'ALREADY_REGISTERED' && (
                      <Link to="/my-reservations" style={{ fontWeight: 650 }}>
                        Go to My Reservations
                      </Link>
                    )}
                  </div>
                </div>
              )}

              <div className="form-grid form-grid-2">
                <TextField
                  id="field-fullName"
                  label="Full Name"
                  required
                  autoComplete="name"
                  value={values.fullName}
                  onChange={(e) => set('fullName')(e.target.value)}
                  error={errors.fullName}
                  readOnly={Boolean(profile)}
                  className="span-2"
                />
                <TextField
                  id="field-studentId"
                  label="Student ID"
                  required
                  autoComplete="off"
                  placeholder="e.g. 20231045"
                  value={values.studentId}
                  onChange={(e) => set('studentId')(e.target.value)}
                  error={errors.studentId}
                  readOnly={Boolean(profile)}
                />
                <TextField
                  id="field-major"
                  label="Major"
                  required
                  list="major-suggestions"
                  autoComplete="off"
                  placeholder="e.g. Computer Science"
                  value={values.major}
                  onChange={(e) => set('major')(e.target.value)}
                  error={errors.major}
                />
                <datalist id="major-suggestions">
                  {(config?.majorSuggestions ?? []).map((major) => (
                    <option key={major} value={major} />
                  ))}
                </datalist>
                <SelectField
                  id="field-academicLevel"
                  label="Academic Level"
                  required
                  value={values.academicLevel}
                  onChange={(e) => set('academicLevel')(e.target.value)}
                  error={errors.academicLevel}
                >
                  <option value="" disabled>
                    Select your level
                  </option>
                  {(config?.academicLevels ?? []).map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </SelectField>
                <TextField
                  id="field-phone"
                  label="Phone Number"
                  required
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="01X XXXX XXXX"
                  value={values.phone}
                  onChange={(e) => set('phone')(e.target.value)}
                  error={errors.phone}
                />
                <TextField
                  id="field-email"
                  label="University Email"
                  required
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder={domains[0] ? `name@${domains[0]}` : 'name@university.edu'}
                  value={values.email}
                  onChange={(e) => set('email')(e.target.value)}
                  error={errors.email}
                  hint={domains[0] ? `Use your @${domains[0]} address.` : undefined}
                  readOnly={Boolean(profile)}
                  className="span-2"
                />
              </div>

              {!profile && (
                <label className="checkbox">
                  <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                  <span>Remember my details on this device</span>
                </label>
              )}

              <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={reserve.isPending || Boolean(finalError)}>
                {reserve.isPending ? (
                  <>
                    <span className="spinner" aria-hidden /> Submitting…
                  </>
                ) : (
                  'Submit Reservation'
                )}
              </button>
              {!profile && (
                <p className="muted" style={{ fontSize: '0.8rem', textAlign: 'center' }}>
                  Next, we'll email a 6-digit PIN to your university email to confirm the reservation.
                </p>
              )}
              <p className="muted" style={{ fontSize: '0.8rem', textAlign: 'center' }}>
                Can't make it after all? Cancel from My Reservations before the activity starts so someone else can take your seat.
              </p>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}

const PIN_ERRORS_THAT_END_THE_REQUEST = new Set(['PIN_REQUEST_INVALID', 'PIN_RESEND_LIMIT', ...FINAL_CODES]);
const RESEND_COOLDOWN_SECONDS = 30;

/** Step 2 of a booking: the student types the 6-digit PIN that was emailed to their university address. */
function PinStep({
  activityId,
  verification,
  onVerification,
  onConfirmed,
  onBack,
}: {
  activityId: number;
  verification: PendingReservationDTO['verification'];
  onVerification: (next: PendingReservationDTO['verification']) => void;
  onConfirmed: (confirmation: ReservationConfirmationDTO) => void;
  onBack: (error?: unknown) => void;
}) {
  const confirm = useConfirmPin(activityId);
  const resend = useResendPin();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [cooldown, setCooldown] = useState(RESEND_COOLDOWN_SECONDS);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const handle = (err: unknown) => {
    if (err instanceof ApiError && PIN_ERRORS_THAT_END_THE_REQUEST.has(err.code)) onBack(err);
    else setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit PIN from your email.');
      return;
    }
    setError(undefined);
    confirm.mutate({ requestId: verification.requestId, code }, { onSuccess: onConfirmed, onError: handle });
  };

  const sendAgain = () => {
    setError(undefined);
    resend.mutate(verification.requestId, {
      onSuccess: (result) => {
        onVerification(result.verification);
        setCode('');
        setCooldown(RESEND_COOLDOWN_SECONDS);
        setNotice(`A new PIN was sent to ${result.verification.email}. The old one no longer works.`);
      },
      onError: handle,
    });
  };

  return (
    <form className="stack pin-step" onSubmit={submit} noValidate>
      <span className="blocker-icon" style={{ background: 'var(--brand-50)', color: 'var(--brand-700)' }} aria-hidden>
        <KeyRound size={28} />
      </span>
      <div>
        <h1>Check your email</h1>
        <p className="muted" style={{ marginTop: 6 }}>
          We sent a 6-digit PIN to <strong>{verification.email}</strong>. Enter it below to confirm your reservation.
        </p>
      </div>
      <div className="alert alert-warning" role="note">
        <Hourglass size={20} />
        <div>
          <div className="alert-title">Your seat is not reserved yet</div>
          The PIN expires in 15 minutes. Can't find the email? Check your Junk / Spam folder.
        </div>
      </div>
      {notice && (
        <div className="alert alert-success" role="status">
          <CircleCheck size={20} />
          <div>{notice}</div>
        </div>
      )}
      {verification.devCode && (
        <div className="dev-code">
          <span>
            Development mode — your PIN is <span className="mono">{verification.devCode}</span>
          </span>
          <button type="button" className="btn btn-sm" onClick={() => setCode(verification.devCode!)}>
            Use PIN
          </button>
        </div>
      )}
      <TextField
        id="field-pin"
        label="6-digit PIN"
        className="code-field"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        maxLength={6}
        value={code}
        onChange={(e) => {
          setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
          setError(undefined);
        }}
        error={error}
        required
        style={{ fontFamily: 'var(--font-mono)', fontSize: '1.4rem', letterSpacing: '0.4em', textAlign: 'center' }}
      />
      <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={confirm.isPending}>
        {confirm.isPending && <span className="spinner" aria-hidden />} Confirm Reservation
      </button>
      <div className="pin-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onBack()}>
          <ArrowLeft size={15} /> Change my details
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={sendAgain} disabled={cooldown > 0 || resend.isPending}>
          {resend.isPending && <span className="spinner" aria-hidden />}
          {cooldown > 0 ? `Send a new PIN (${cooldown}s)` : 'Send a new PIN'}
        </button>
      </div>
    </form>
  );
}

/** The API message often starts with the same headline ("Fully Booked: …"); show only the extra detail. */
function ErrorDetail({ title, message }: { title?: string; message: string }) {
  const detail = title && message.startsWith(title) ? message.slice(title.length).replace(/^[:.\s]+/, '') : message;
  return detail ? <div>{detail}</div> : null;
}

function SummaryItem({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <li>
      <Icon size={17} />
      <span>
        <span className="label">{label}</span>
        <span className="value">{value}</span>
      </span>
    </li>
  );
}

function Blocker({
  icon: Icon,
  tone,
  title,
  body,
  action,
}: {
  icon: LucideIcon;
  tone: 'success' | 'warning' | 'danger' | 'info';
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="blocker" role="status">
      <span className="blocker-icon" style={{ background: `var(--${tone}-bg)`, color: `var(--${tone})` }}>
        <Icon size={30} />
      </span>
      <h2>{title}</h2>
      <p className="muted">{body}</p>
      {action}
    </div>
  );
}

function UnavailablePanel({ activity }: { activity: ActivityDTO }) {
  const browse = (
    <Link to={browseLink(activity)} className="btn btn-primary">
      Browse other activities
    </Link>
  );
  switch (activity.status) {
    case 'full':
      return (
        <Blocker
          icon={Users}
          tone="warning"
          title="Fully Booked"
          body={`All ${activity.capacity} seats are taken. Seats can free up if someone cancels, so check back before registration closes.`}
          action={browse}
        />
      );
    case 'registration_closed':
      return (
        <Blocker
          icon={Hourglass}
          tone="info"
          title="Registration Closed"
          body={`Registration for this activity closed ${formatDeadline(activity.registrationDeadline)}.`}
          action={browse}
        />
      );
    case 'cancelled':
      return <Blocker icon={Ban} tone="danger" title="Activity cancelled" body="This activity has been cancelled." action={browse} />;
    default:
      return (
        <Blocker icon={CalendarDays} tone="info" title="Event ended" body="This event has ended. Registration is closed." action={browse} />
      );
  }
}
