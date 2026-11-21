import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { parseRosterFile } from '../../shared/roster.ts';
import { buildXlsx } from '../src/lib/xlsx.ts';
import { startTestApp, studentDetails, type TestApp } from './helpers.ts';

describe('booking PIN sent by email', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await startTestApp('2026-09-28T09:00', { emailPin: true });
  });

  afterEach(async () => {
    await t.close();
  });

  it('holds the booking until the student enters the emailed PIN, then signs them in', async () => {
    const activity = t.activity();
    const client = t.client();

    const pending = await client.post(`/activities/${activity.id}/reservations`, studentDetails(1));
    assert.equal(pending.status, 202);
    const { requestId, devCode, email } = pending.body.verification;
    assert.equal(email, 'student1@badyauni.edu.eg');
    assert.match(devCode, /^\d{6}$/);

    // The email carries the PIN; nothing is reserved yet.
    const mail = t.mailer.sent.at(-1)!;
    assert.equal(mail.to, 'student1@badyauni.edu.eg');
    assert.match(mail.subject, new RegExp(`PIN: ${devCode}`));
    assert.match(mail.text, new RegExp(devCode));
    assert.equal(t.services.activities.getPublic(activity.id).registeredCount, 0);

    const wrong = devCode === '000000' ? '111111' : '000000';
    const bad = await client.post('/reservations/confirm', { requestId, code: wrong });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'CODE_INVALID');

    const mailsBefore = t.mailer.sent.length;
    const confirmed = await client.post('/reservations/confirm', { requestId, code: devCode });
    assert.equal(confirmed.status, 201);
    assert.match(confirmed.body.reservation.code, /^BDY-/);
    assert.equal(confirmed.body.activity.registeredCount, 1);
    assert.equal(t.mailer.sent.length, mailsBefore, 'no second email: the PIN email already had the details');

    // A PIN works once.
    const reused = await client.post('/reservations/confirm', { requestId, code: devCode });
    assert.equal(reused.body.error.code, 'PIN_REQUEST_INVALID');

    // Signed in now, so the next booking is confirmed straight away.
    assert.equal((await client.get('/me/reservations')).status, 200);
    const other = t.activity({ name: 'Padel', date: '2026-10-01' });
    assert.equal((await client.post(`/activities/${other.id}/reservations`, studentDetails(1))).status, 201);
  });

  it('locks a PIN after five wrong attempts and lets the student ask for a new one', async () => {
    const activity = t.activity();
    const client = t.client();
    const { requestId, devCode } = (await client.post(`/activities/${activity.id}/reservations`, studentDetails(1))).body.verification;
    const wrong = devCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) assert.equal((await client.post('/reservations/confirm', { requestId, code: wrong })).body.error.code, 'CODE_INVALID');
    assert.equal((await client.post('/reservations/confirm', { requestId, code: wrong })).body.error.code, 'CODE_LOCKED');
    assert.equal((await client.post('/reservations/confirm', { requestId, code: devCode })).body.error.code, 'CODE_LOCKED');

    const resent = await client.post('/reservations/resend-pin', { requestId });
    assert.equal(resent.status, 200);
    const fresh = resent.body.verification.devCode;
    assert.equal(t.mailer.sent.at(-1)?.subject.includes(fresh), true);
    assert.equal((await client.post('/reservations/confirm', { requestId, code: fresh })).status, 201);
  });

  it('expires a PIN after 15 minutes', async () => {
    const activity = t.activity();
    const client = t.client();
    const { requestId, devCode } = (await client.post(`/activities/${activity.id}/reservations`, studentDetails(1))).body.verification;
    t.clock.set('2026-09-28T09:16');
    assert.equal((await client.post('/reservations/confirm', { requestId, code: devCode })).body.error.code, 'CODE_EXPIRED');
  });

  it('sends no PIN for a booking that cannot happen, and re-checks seats when the PIN arrives', async () => {
    const activity = t.activity({ capacity: 1 });
    const first = t.client();
    const second = t.client();
    const a = (await first.post(`/activities/${activity.id}/reservations`, studentDetails(1))).body.verification;
    const b = (await second.post(`/activities/${activity.id}/reservations`, studentDetails(2))).body.verification;

    assert.equal((await first.post('/reservations/confirm', { requestId: a.requestId, code: a.devCode })).status, 201);
    const late = await second.post('/reservations/confirm', { requestId: b.requestId, code: b.devCode });
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'FULLY_BOOKED');

    const mails = t.mailer.sent.length;
    const third = await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(3));
    assert.equal(third.body.error.code, 'FULLY_BOOKED');
    assert.equal(t.mailer.sent.length, mails);
  });
});

describe('university student list (Student ID ↔ email)', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await startTestApp();
  });

  afterEach(async () => {
    await t.close();
  });

  const roster = [
    { studentId: '20250001', email: 'student1@badyauni.edu.eg', name: 'Student Number 1' },
    { studentId: '20250002', email: 'Student2@BadyaUni.edu.eg', name: 'Student Number 2' },
  ];

  it('only staff can upload the list', async () => {
    assert.equal((await t.client().put('/admin/roster', { entries: roster })).status, 401);
  });

  it('refuses a booking whose Student ID and email do not match the list, without saying which is wrong', async () => {
    const admin = t.client();
    await admin.loginAdmin();
    const activity = t.activity();

    // No list yet: the check is off.
    assert.equal((await admin.get('/admin/roster')).body.active, false);
    assert.equal((await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(5))).status, 201);

    const uploaded = await admin.put('/admin/roster', { entries: roster });
    assert.equal(uploaded.status, 200);
    assert.deepEqual([uploaded.body.count, uploaded.body.active], [2, true]);

    const wrongEmail = await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(1, { email: 'student9@badyauni.edu.eg' }));
    assert.equal(wrongEmail.status, 400);
    assert.equal(wrongEmail.body.error.code, 'STUDENT_RECORD_MISMATCH');
    assert.match(wrongEmail.body.error.message, /one of them is incorrect/);
    assert.deepEqual(Object.keys(wrongEmail.body.error.fields).sort(), ['email', 'studentId']);

    const wrongId = await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(9, { email: 'student1@badyauni.edu.eg' }));
    assert.equal(wrongId.body.error.code, 'STUDENT_RECORD_MISMATCH');
    assert.equal(wrongId.body.error.message, wrongEmail.body.error.message);

    // Case of the email in the list does not matter.
    assert.equal((await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(2))).status, 201);

    assert.equal((await admin.delete('/admin/roster')).body.active, false);
    assert.equal((await t.client().post(`/activities/${activity.id}/reservations`, studentDetails(9))).status, 201);
  });

  it('reads the list from Excel and CSV files, with English or Arabic headers', () => {
    const xlsx = buildXlsx('Students', ['الاسم', 'رقم الطالب', 'البريد الجامعي', 'الموبايل'], [
      ['Ahmed Ali', 20231045, 'Ahmed.Ali@badyauni.edu.eg', '01012345678'],
      ['Mona Samir', '2023-77', 'mona@badyauni.edu.eg', '01100000000'],
      ['Bad Row', '', 'x@badyauni.edu.eg', ''],
      ['Ahmed Again', 20231045, 'other@badyauni.edu.eg', ''],
    ]);
    const fromExcel = parseRosterFile('students.xlsx', xlsx);
    assert.deepEqual(fromExcel.entries, [
      { studentId: '20231045', email: 'ahmed.ali@badyauni.edu.eg', name: 'Ahmed Ali' },
      { studentId: '2023-77', email: 'mona@badyauni.edu.eg', name: 'Mona Samir' },
    ]);
    assert.equal(fromExcel.columns.studentId, 'رقم الطالب');
    assert.equal(fromExcel.skipped.length, 1);
    assert.deepEqual(fromExcel.duplicates, ['20231045']);

    const csv = 'Email;Student ID\r\n"s1@badyauni.edu.eg";20250001\r\ns2@badyauni.edu.eg;20250002\r\n';
    const fromCsv = parseRosterFile('students.csv', strToU8(`﻿${csv}`));
    assert.deepEqual(fromCsv.entries.map((e) => e.studentId), ['20250001', '20250002']);

    assert.throws(() => parseRosterFile('x.xlsx', zipSync({ 'a.txt': strToU8('hi') })), /worksheet/);
    assert.throws(() => parseRosterFile('x.csv', strToU8('just,text\nno,emails')), /email/);
  });
});
