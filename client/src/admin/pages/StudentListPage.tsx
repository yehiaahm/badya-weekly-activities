import { FileSpreadsheet, ShieldCheck, ShieldOff, Trash2, Upload } from 'lucide-react';
import { useRef, useState, type ChangeEvent } from 'react';
import { parseRosterFile, type RosterParseResult } from '@shared/roster.ts';
import { useConfirm, useToast } from '../../components/feedback.tsx';
import { ErrorState, LoadingState } from '../../components/ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { useConfig } from '../../lib/queries.ts';
import { DEFAULT_TIME_ZONE } from '../../lib/time.ts';
import { PageHeader } from '../AdminLayout.tsx';
import { useClearRoster, useReplaceRoster, useRoster } from '../queries.ts';

const PREVIEW_ROWS = 5;

/** The university's Student ID ↔ email list, used to refuse bookings with a wrong ID or email. */
export function StudentListPage() {
  const roster = useRoster();
  const replace = useReplaceRoster();
  const clear = useClearRoster();
  const confirm = useConfirm();
  const toast = useToast();
  const timeZone = useConfig().data?.timeZone ?? DEFAULT_TIME_ZONE;
  const fileInput = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<(RosterParseResult & { fileName: string }) | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const pickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setPreview(null);
    setFileError(null);
    try {
      const result = parseRosterFile(file.name, new Uint8Array(await file.arrayBuffer()));
      if (result.entries.length === 0) throw new Error('No rows with both a valid Student ID and a valid email were found.');
      setPreview({ ...result, fileName: file.name });
    } catch (error) {
      setFileError(error instanceof Error ? error.message : 'This file could not be read.');
    }
  };

  const save = async () => {
    if (!preview) return;
    const current = roster.data?.count ?? 0;
    if (current > 0) {
      const ok = await confirm({
        title: 'Replace the student list?',
        message: `The current list (${current.toLocaleString('en')} students) will be replaced by the ${preview.entries.length.toLocaleString('en')} students in ${preview.fileName}.`,
        confirmLabel: 'Replace list',
      });
      if (!ok) return;
    }
    replace.mutate(preview.entries, {
      onSuccess: (status) => {
        setPreview(null);
        toast.success(`Student list saved: ${status.count.toLocaleString('en')} students. The check is on.`);
      },
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  const remove = async () => {
    const ok = await confirm({
      title: 'Remove the student list?',
      message: 'Bookings will no longer be checked against the university list until you upload a new one.',
      confirmLabel: 'Remove list',
      tone: 'danger',
    });
    if (!ok) return;
    clear.mutate(undefined, {
      onSuccess: () => toast.success('Student list removed. The check is off.'),
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  const status = roster.data;

  return (
    <>
      <PageHeader
        title="Student List"
        description="The university's official Student IDs and emails. While a list is uploaded, a student can only book if the Student ID and email they enter match the same row."
      />

      <section className="card card-pad stack">
        {roster.isPending ? (
          <LoadingState />
        ) : roster.error ? (
          <ErrorState error={roster.error} onRetry={() => void roster.refetch()} />
        ) : status?.active ? (
          <div className="roster-status">
            <span className="roster-icon is-on" aria-hidden>
              <ShieldCheck size={26} />
            </span>
            <div>
              <h2>Check is on</h2>
              <p className="muted">
                <strong>{status.count.toLocaleString('en')}</strong> students
                {status.importedAt &&
                  ` · uploaded ${new Date(status.importedAt).toLocaleString('en-GB', { timeZone, dateStyle: 'medium', timeStyle: 'short' })}`}
              </p>
            </div>
            <button type="button" className="btn btn-danger btn-sm" onClick={remove} disabled={clear.isPending}>
              <Trash2 size={15} /> Remove list
            </button>
          </div>
        ) : (
          <div className="roster-status">
            <span className="roster-icon" aria-hidden>
              <ShieldOff size={26} />
            </span>
            <div>
              <h2>Check is off</h2>
              <p className="muted">No list uploaded yet, so any Student ID and email pair is accepted. Upload the list to turn the check on.</p>
            </div>
          </div>
        )}
      </section>

      <section className="card card-pad stack" style={{ marginTop: 16 }}>
        <div>
          <h2>{status?.active ? 'Upload a new list' : 'Upload the list'}</h2>
          <p className="muted" style={{ marginTop: 4 }}>
            An Excel (.xlsx) or CSV file with a <strong>Student ID</strong> column and a <strong>university email</strong> column. Headers can
            be in English or Arabic, and other columns (name, phone…) are fine. Uploading replaces the whole list.
          </p>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
          onChange={(event) => void pickFile(event)}
          hidden
        />
        <div>
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}>
            <FileSpreadsheet size={16} /> Choose file…
          </button>
        </div>

        {fileError && (
          <div className="alert alert-danger" role="alert">
            <div>
              <div className="alert-title">This file can't be used</div>
              {fileError}
            </div>
          </div>
        )}

        {preview && (
          <div className="stack">
            <div className="alert alert-success" role="status">
              <div>
                <div className="alert-title">
                  {preview.entries.length.toLocaleString('en')} students found in {preview.fileName}
                </div>
                Student ID from “{preview.columns.studentId}”, email from “{preview.columns.email}”
                {preview.columns.name ? `, name from “${preview.columns.name}”` : ''}.
              </div>
            </div>

            {(preview.skipped.length > 0 || preview.duplicates.length > 0) && (
              <div className="alert alert-warning" role="note">
                <div>
                  {preview.skipped.length > 0 && (
                    <>
                      <div className="alert-title">{preview.skipped.length} row(s) will be left out</div>
                      <ul className="roster-issues">
                        {preview.skipped.slice(0, PREVIEW_ROWS).map((issue) => (
                          <li key={issue.row}>
                            Row {issue.row}: {issue.reason}
                          </li>
                        ))}
                        {preview.skipped.length > PREVIEW_ROWS && <li>…and {preview.skipped.length - PREVIEW_ROWS} more</li>}
                      </ul>
                    </>
                  )}
                  {preview.duplicates.length > 0 && (
                    <div>
                      {preview.duplicates.length} repeated Student ID(s) — only the first row of each is kept (e.g.{' '}
                      {preview.duplicates.slice(0, 3).join(', ')}).
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Student ID</th>
                    <th>University email</th>
                    <th>Name</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.entries.slice(0, PREVIEW_ROWS).map((entry) => (
                    <tr key={entry.studentId}>
                      <td className="mono">{entry.studentId}</td>
                      <td>{entry.email}</td>
                      <td>{entry.name || <span className="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.entries.length > PREVIEW_ROWS && (
              <p className="muted" style={{ fontSize: '0.85rem' }}>
                Showing the first {PREVIEW_ROWS} of {preview.entries.length.toLocaleString('en')}.
              </p>
            )}

            <div className="roster-actions">
              <button type="button" className="btn" onClick={() => setPreview(null)} disabled={replace.isPending}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={replace.isPending}>
                {replace.isPending ? <span className="spinner" aria-hidden /> : <Upload size={16} />} Save{' '}
                {preview.entries.length.toLocaleString('en')} students
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
