import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { __testables as jobs } from '../../src/jobs';
import { Notification, Session } from '../../src/models';
import {
  API,
  addUserSkill,
  auth,
  connectUsers,
  getApp,
  registerUser,
  seedSkill,
  type TestUser,
} from '../helpers/api';
import { clearDb, startTestDb, stopTestDb } from '../helpers/db';

beforeAll(async () => {
  await startTestDb();
});
afterAll(async () => {
  await stopTestDb();
});
afterEach(async () => {
  await clearDb();
});

const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

/** Aarav learns Figma from Priya; they are connected. Aarav invites Priya to a session. */
async function invited(): Promise<{ aarav: TestUser; priya: TestUser; sessionId: string }> {
  const figma = await seedSkill('Figma', 'Design');
  const aarav = await registerUser({ name: 'Aarav Mehta' });
  const priya = await registerUser({ name: 'Priya Sharma' });
  await addUserSkill(priya.accessToken, figma, 'TEACH', 'ADVANCED');
  await addUserSkill(aarav.accessToken, figma, 'LEARN', 'BEGINNER');
  await connectUsers(aarav, priya, figma);

  const created = await request(getApp())
    .post(`${API}/sessions`)
    .set(auth(aarav.accessToken))
    .send({
      partnerId: priya.id,
      role: 'LEARNER',
      skillId: figma,
      scheduledAt: hoursFromNow(24),
      durationMinutes: 60,
      mode: 'ONLINE',
      meetingLink: 'https://meet.example.com/abc',
    })
    .expect(201);
  expect(created.body.data.status).toBe('SCHEDULED');
  expect(String(created.body.data.proposedBy)).toBe(aarav.id);
  return { aarav, priya, sessionId: created.body.data._id };
}

const post = (user: TestUser, path: string, body?: object) =>
  request(getApp()).post(`${API}${path}`).set(auth(user.accessToken)).send(body ?? {});

describe('session invitations', () => {
  it('waits for the invited student, who can accept', async () => {
    const { aarav, priya, sessionId } = await invited();

    // The proposer cannot accept their own invitation.
    await post(aarav, `/sessions/${sessionId}/confirm`).expect(409);

    const accepted = await post(priya, `/sessions/${sessionId}/confirm`).expect(200);
    expect(accepted.body.data.status).toBe('CONFIRMED');
    expect(await Notification.exists({ user: aarav.id, type: 'SESSION_ACCEPTED' })).toBeTruthy();
    // Priya's invitation has been answered, so it leaves her notification centre.
    expect(await Notification.exists({ user: priya.id, type: 'SESSION_SCHEDULED', read: false })).toBeFalsy();
  });

  it('can be declined, which tells the proposer and ends it', async () => {
    const { aarav, priya, sessionId } = await invited();

    await post(aarav, `/sessions/${sessionId}/decline`).expect(409);
    const declined = await post(priya, `/sessions/${sessionId}/decline`, { reason: 'Exams that week' }).expect(200);
    expect(declined.body.data.status).toBe('DECLINED');

    const notice = await Notification.findOne({ user: aarav.id, type: 'SESSION_DECLINED' }).lean();
    expect(notice?.body).toContain('Exams that week');

    // A declined session cannot be revived by accepting it, nor marked done.
    await post(priya, `/sessions/${sessionId}/confirm`).expect(409);
    await Session.updateOne({ _id: sessionId }, { $set: { scheduledAt: new Date(Date.now() - 2 * 3600_000) } });
    await post(aarav, `/sessions/${sessionId}/complete`).expect(409);
  });

  it('lets the invited student suggest another time, which the proposer then answers', async () => {
    const { aarav, priya, sessionId } = await invited();

    const counter = await request(getApp())
      .patch(`${API}/sessions/${sessionId}`)
      .set(auth(priya.accessToken))
      .send({ scheduledAt: hoursFromNow(48) })
      .expect(200);
    expect(counter.body.data.status).toBe('SCHEDULED');
    expect(String(counter.body.data.proposedBy)).toBe(priya.id);

    const notice = await Notification.findOne({ user: aarav.id, type: 'SESSION_SCHEDULED' })
      .sort({ createdAt: -1 })
      .lean();
    expect(notice?.title).toBe('New time for Figma');
    expect(notice?.body).toMatch(/^Priya Sharma suggests /);

    // Now Priya is the one waiting, and Aarav the one who answers.
    await post(priya, `/sessions/${sessionId}/confirm`).expect(409);
    await post(aarav, `/sessions/${sessionId}/confirm`).expect(200);
  });

  it('needs agreement again when a confirmed session moves, but not for a new meeting link', async () => {
    const { aarav, priya, sessionId } = await invited();
    await post(priya, `/sessions/${sessionId}/confirm`).expect(200);

    const relinked = await request(getApp())
      .patch(`${API}/sessions/${sessionId}`)
      .set(auth(aarav.accessToken))
      .send({ meetingLink: 'https://meet.example.com/new' })
      .expect(200);
    expect(relinked.body.data.status).toBe('CONFIRMED');

    const moved = await request(getApp())
      .patch(`${API}/sessions/${sessionId}`)
      .set(auth(aarav.accessToken))
      .send({ scheduledAt: hoursFromNow(30) })
      .expect(200);
    expect(moved.body.data.status).toBe('SCHEDULED');
    expect(String(moved.body.data.proposedBy)).toBe(aarav.id);
  });

  it('calls a withdrawn invitation withdrawn, not cancelled', async () => {
    const { aarav, priya, sessionId } = await invited();
    await post(aarav, `/sessions/${sessionId}/cancel`).expect(200);
    const notice = await Notification.findOne({ user: priya.id, type: 'SESSION_CANCELLED' }).lean();
    expect(notice?.title).toBe('Figma invite withdrawn');
  });

  it('reminds only about accepted sessions, and expires invitations nobody answered', async () => {
    const { priya, sessionId } = await invited();
    const other = await invited();
    await post(other.priya, `/sessions/${other.sessionId}/confirm`).expect(200);

    // Both start in 30 minutes.
    const soon = new Date(Date.now() + 30 * 60_000);
    await Session.updateMany({}, { $set: { scheduledAt: soon } });
    await jobs.sendSessionReminders();
    expect(await Notification.exists({ user: priya.id, type: 'SESSION_REMINDER' })).toBeFalsy();
    expect(await Notification.exists({ user: other.priya.id, type: 'SESSION_REMINDER' })).toBeTruthy();

    // The unanswered one's time comes and goes.
    await Session.updateOne({ _id: sessionId }, { $set: { scheduledAt: new Date(Date.now() - 60_000) } });
    await jobs.expireUnansweredSessions();
    expect((await Session.findById(sessionId).lean())?.status).toBe('EXPIRED');
    expect((await Session.findById(other.sessionId).lean())?.status).toBe('CONFIRMED');
  });
});
