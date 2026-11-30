import { Types } from 'mongoose';
import {
  Connection,
  Session,
  Skill,
  User,
  pairKeyOf,
  type SessionDoc,
} from '../../models';
import { RT, emitToUser } from '../../realtime/bus';
import { POINTS, type SessionMode, type SessionStatus } from '../../types/domain';
import { ApiError } from '../../utils/errors';
import { paginate, type Paginated } from '../../utils/pagination';
import { evaluateBadges, touchStreak } from '../gamification/service';
import { clip, formatWhen, sessionPlace } from '../notifications/format';
import { actorData, notify, resolveNotifications, timeZoneOf } from '../notifications/service';

export interface CreateSessionInput {
  /** The other participant. The caller's role determines who teaches. */
  partnerId: string;
  role: 'TEACHER' | 'LEARNER';
  skillId: string;
  scheduledAt: Date;
  durationMinutes: number;
  mode: SessionMode;
  meetingLink?: string;
  location?: string;
  notes?: string;
}

const POPULATE = [
  { path: 'teacher', select: 'name profileImage college isOnline' },
  { path: 'learner', select: 'name profileImage college isOnline' },
  { path: 'skill', select: 'name' },
];

function assertParticipant(session: SessionDoc, userId: string): void {
  const isParticipant =
    String(session.teacher) === userId || String(session.learner) === userId;
  if (!isParticipant) throw ApiError.forbidden('You are not part of this session');
}

/** Who made the current proposal. Older sessions predate the field and use their creator. */
export function proposerOf(session: Pick<SessionDoc, 'proposedBy' | 'createdBy'>): string {
  return String(session.proposedBy ?? session.createdBy);
}

function partnerOf(session: SessionDoc, userId: string): Types.ObjectId {
  return String(session.teacher) === userId ? session.learner : session.teacher;
}

async function loadSession(sessionId: string): Promise<SessionDoc> {
  if (!Types.ObjectId.isValid(sessionId)) throw ApiError.badRequest('Invalid session id');
  const session = await Session.findById(sessionId);
  if (!session) throw ApiError.notFound('Session not found');
  return session;
}

/**
 * Detects a clash with another accepted session for either participant.
 *
 * Only CONFIRMED sessions hold time. An unanswered invitation does not, or one student
 * could block another's evening by proposing and never following up. The check runs when
 * a time is proposed and again when it is accepted.
 *
 * Two sessions overlap when each starts before the other ends. Expressed against stored
 * fields that is: existing.scheduledAt < newEnd AND existing end > newStart, where the
 * existing end is computed from its own duration.
 */
async function assertNoClash(
  participantIds: Types.ObjectId[],
  startsAt: Date,
  durationMinutes: number,
  excludeSessionId?: Types.ObjectId,
): Promise<void> {
  const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);

  const filter: Record<string, unknown> = {
    status: 'CONFIRMED',
    $or: [{ teacher: { $in: participantIds } }, { learner: { $in: participantIds } }],
    scheduledAt: { $lt: endsAt },
    $expr: {
      $gt: [
        { $add: ['$scheduledAt', { $multiply: ['$durationMinutes', 60_000] }] },
        startsAt,
      ],
    },
  };
  if (excludeSessionId) filter._id = { $ne: excludeSessionId };

  const clash = await Session.findOne(filter).select('scheduledAt durationMinutes').lean();
  if (clash) {
    throw ApiError.conflict('That time clashes with another session already on the calendar', {
      clashingSessionAt: clash.scheduledAt,
    });
  }
}

export async function createSession(
  userId: string,
  input: CreateSessionInput,
): Promise<SessionDoc> {
  if (userId === input.partnerId) {
    throw ApiError.badRequest('A session needs two different students');
  }
  if (input.scheduledAt.getTime() <= Date.now()) {
    throw ApiError.badRequest('Sessions must be scheduled in the future');
  }

  // Scheduling is gated on an accepted request, same as chat.
  const connected = await Connection.exists({
    pairKey: pairKeyOf(userId, input.partnerId),
    active: true,
  });
  if (!connected) {
    throw ApiError.forbidden('You can only schedule sessions with students you are connected to');
  }

  const skill = await Skill.findById(input.skillId).select('name').lean();
  if (!skill) throw ApiError.notFound('Skill not found');

  if (input.mode === 'ONLINE' && !input.meetingLink) {
    throw ApiError.badRequest('An online session needs a meeting link');
  }
  if (input.mode === 'OFFLINE' && !input.location) {
    throw ApiError.badRequest('An in-person session needs a location');
  }

  const teacher = new Types.ObjectId(input.role === 'TEACHER' ? userId : input.partnerId);
  const learner = new Types.ObjectId(input.role === 'TEACHER' ? input.partnerId : userId);

  await assertNoClash([teacher, learner], input.scheduledAt, input.durationMinutes);

  const session = await Session.create({
    teacher,
    learner,
    skill: skill._id,
    scheduledAt: input.scheduledAt,
    durationMinutes: input.durationMinutes,
    mode: input.mode,
    meetingLink: input.meetingLink,
    location: input.location,
    notes: input.notes,
    // An invitation until the other student accepts it.
    status: 'SCHEDULED',
    createdBy: userId,
    proposedBy: userId,
  });

  const partnerId = String(input.role === 'TEACHER' ? learner : teacher);
  const [creator, zone] = await Promise.all([
    User.findById(userId).select('name profileImage').lean(),
    timeZoneOf(partnerId),
  ]);
  await notify({
    user: partnerId,
    type: 'SESSION_SCHEDULED',
    title: `${skill.name} session invite`,
    body: `${creator?.name ?? 'Your partner'} suggests ${formatWhen(input.scheduledAt, zone)} · ${sessionPlace(input.mode, input.location)}`,
    data: { sessionId: String(session._id), screen: 'SessionDetails', ...actorData(creator) },
    collapseId: `session:${String(session._id)}`,
  });
  emitToUser(partnerId, RT.SESSION_UPDATED, { sessionId: String(session._id) });

  return session.populate(POPULATE);
}

export interface ListSessionsInput {
  status?: SessionStatus;
  /** Filters relative to now, for the "Upcoming" and "Past" tabs. */
  when?: 'upcoming' | 'past';
  role?: 'teacher' | 'learner';
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
}

export async function listSessions(
  userId: string,
  input: ListSessionsInput,
): Promise<Paginated<unknown>> {
  const uid = new Types.ObjectId(userId);
  const filter: Record<string, unknown> = {};

  if (input.role === 'teacher') filter.teacher = uid;
  else if (input.role === 'learner') filter.learner = uid;
  else filter.$or = [{ teacher: uid }, { learner: uid }];

  if (input.status) filter.status = input.status;

  const range: Record<string, Date> = {};
  if (input.from) range.$gte = input.from;
  if (input.to) range.$lte = input.to;
  if (input.when === 'upcoming') range.$gte = range.$gte ?? new Date();
  if (input.when === 'past') range.$lt = new Date();
  if (Object.keys(range).length > 0) filter.scheduledAt = range;

  const skip = (input.page - 1) * input.limit;
  const [items, total] = await Promise.all([
    Session.find(filter)
      .populate(POPULATE)
      // Upcoming reads best soonest-first; history reads best newest-first.
      .sort({ scheduledAt: input.when === 'past' ? -1 : 1 })
      .skip(skip)
      .limit(input.limit)
      .lean(),
    Session.countDocuments(filter),
  ]);

  return paginate(items, total, input);
}

export async function getSession(sessionId: string, userId: string) {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);
  return session.populate(POPULATE);
}

export async function updateSession(
  sessionId: string,
  userId: string,
  patch: Partial<Pick<CreateSessionInput, 'scheduledAt' | 'durationMinutes' | 'mode' | 'meetingLink' | 'location' | 'notes'>>,
) {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);

  if (session.status !== 'SCHEDULED' && session.status !== 'CONFIRMED') {
    throw ApiError.conflict(`A ${session.status.toLowerCase().replace('_', ' ')} session cannot be changed`);
  }

  const nextStart = patch.scheduledAt ?? session.scheduledAt;
  const nextDuration = patch.durationMinutes ?? session.durationMinutes;

  if (patch.scheduledAt && patch.scheduledAt.getTime() <= Date.now()) {
    throw ApiError.badRequest('Sessions must be scheduled in the future');
  }

  // Changing when, how long or where is a new proposal the other student has to agree to.
  // That is also how "suggest another time" works: the answer to an invitation is a
  // counter-invitation. A new meeting link or note is just a detail.
  const changed = (a: unknown, b: unknown) => a !== undefined && String(a) !== String(b ?? '');
  const reproposed =
    (patch.scheduledAt !== undefined && patch.scheduledAt.getTime() !== session.scheduledAt.getTime()) ||
    changed(patch.durationMinutes, session.durationMinutes) ||
    changed(patch.mode, session.mode) ||
    changed(patch.location, session.location);

  if (reproposed) {
    await assertNoClash([session.teacher, session.learner], nextStart, nextDuration, session._id);
  }

  const wasConfirmed = session.status === 'CONFIRMED';
  if (patch.scheduledAt) session.scheduledAt = patch.scheduledAt;
  if (patch.durationMinutes) session.durationMinutes = patch.durationMinutes;
  if (patch.mode) session.mode = patch.mode;
  if (patch.meetingLink !== undefined) session.meetingLink = patch.meetingLink;
  if (patch.location !== undefined) session.location = patch.location;
  if (patch.notes !== undefined) session.notes = patch.notes;

  if (reproposed) {
    session.status = 'SCHEDULED';
    session.proposedBy = new Types.ObjectId(userId);
    session.reminderSentAt = undefined;
  }

  await session.save();

  const otherId = partnerOf(session, userId);
  // Their copy of the old invitation is answered by this one.
  await resolveNotifications(userId, ['SESSION_SCHEDULED'], { sessionId: String(session._id) });
  const [editor, skill, zone] = await Promise.all([
    User.findById(userId).select('name profileImage').lean(),
    Skill.findById(session.skill).select('name').lean(),
    timeZoneOf(otherId),
  ]);
  const skillName = skill?.name ?? 'Your';
  const who = editor?.name ?? 'Your partner';
  const where = sessionPlace(session.mode, session.location);
  await notify({
    user: otherId,
    type: 'SESSION_SCHEDULED',
    title: !reproposed
      ? `${skillName} session updated`
      : wasConfirmed
        ? `${skillName} session: new time`
        : `New time for ${skillName}`,
    body: reproposed
      ? `${who} suggests ${formatWhen(session.scheduledAt, zone)} · ${where}`
      : `${who} changed the details for ${formatWhen(session.scheduledAt, zone)}.`,
    data: { sessionId: String(session._id), screen: 'SessionDetails', ...actorData(editor) },
    collapseId: `session:${String(session._id)}`,
  });
  emitToUser(String(otherId), RT.SESSION_UPDATED, { sessionId: String(session._id) });

  return session.populate(POPULATE);
}

/** Checks the caller is the one being asked: a participant, and not the proposer. */
function assertCanAnswer(session: SessionDoc, userId: string): void {
  if (session.status !== 'SCHEDULED') {
    throw ApiError.conflict(
      session.status === 'CONFIRMED'
        ? 'This session is already confirmed'
        : `This invitation is no longer open (the session is ${session.status.toLowerCase().replace('_', ' ')})`,
    );
  }
  if (proposerOf(session) === userId) {
    throw ApiError.conflict('You proposed this time, so the other student has to answer it');
  }
  if (session.scheduledAt.getTime() <= Date.now()) {
    throw ApiError.conflict('This invitation expired: the time has already passed');
  }
}

/** Accepts an invitation (or a suggested new time). The session is then on. */
export async function confirmSession(sessionId: string, userId: string) {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);
  assertCanAnswer(session, userId);

  // Something else may have been booked into this slot since it was proposed.
  await assertNoClash([session.teacher, session.learner], session.scheduledAt, session.durationMinutes, session._id);

  session.status = 'CONFIRMED';
  await session.save();
  await resolveNotifications(userId, ['SESSION_SCHEDULED'], { sessionId: String(session._id) });

  const proposerId = proposerOf(session);
  const [accepter, skill, zone] = await Promise.all([
    User.findById(userId).select('name profileImage').lean(),
    Skill.findById(session.skill).select('name').lean(),
    timeZoneOf(proposerId),
  ]);
  await notify({
    user: proposerId,
    type: 'SESSION_ACCEPTED',
    title: `${skill?.name ?? 'Your'} session confirmed`,
    body: `${accepter?.name ?? 'Your partner'} accepted ${formatWhen(session.scheduledAt, zone)} · ${sessionPlace(session.mode, session.location)}`,
    data: { sessionId: String(session._id), screen: 'SessionDetails', ...actorData(accepter) },
    collapseId: `session:${String(session._id)}`,
  });
  emitToUser(proposerId, RT.SESSION_UPDATED, { sessionId: String(session._id) });

  return session.populate(POPULATE);
}

/** Says no to an invitation. The proposer is told kindly; the session leaves both calendars. */
export async function declineSession(sessionId: string, userId: string, reason?: string) {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);
  assertCanAnswer(session, userId);

  session.status = 'DECLINED';
  session.cancelledBy = new Types.ObjectId(userId);
  if (reason?.trim()) session.cancelReason = reason.trim();
  await session.save();
  await resolveNotifications(userId, ['SESSION_SCHEDULED'], { sessionId: String(session._id) });

  const proposerId = proposerOf(session);
  const [decliner, skill, zone] = await Promise.all([
    User.findById(userId).select('name profileImage').lean(),
    Skill.findById(session.skill).select('name').lean(),
    timeZoneOf(proposerId),
  ]);
  await notify({
    user: proposerId,
    type: 'SESSION_DECLINED',
    title: `${skill?.name ?? 'Your'} session declined`,
    body:
      `${decliner?.name ?? 'Your partner'} can’t make ${formatWhen(session.scheduledAt, zone)}.` +
      (reason?.trim() ? ` “${clip(reason, 90)}”` : ''),
    data: { sessionId: String(session._id), screen: 'SessionDetails', ...actorData(decliner) },
    collapseId: `session:${String(session._id)}`,
  });
  emitToUser(proposerId, RT.SESSION_UPDATED, { sessionId: String(session._id) });

  return session.populate(POPULATE);
}

export async function cancelSession(sessionId: string, userId: string, reason?: string) {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);

  if (session.status === 'COMPLETED') throw ApiError.conflict('A completed session cannot be cancelled');
  if (session.status !== 'SCHEDULED' && session.status !== 'CONFIRMED') return session.populate(POPULATE);

  // Cancelling an invitation nobody has accepted yet is withdrawing it.
  const withdrawn = session.status === 'SCHEDULED';
  session.status = 'CANCELLED';
  session.cancelledBy = new Types.ObjectId(userId);
  if (reason) session.cancelReason = reason;
  await session.save();

  // The session is off, so its invitations and reminders are moot for both students.
  await Promise.all(
    [session.teacher, session.learner].map((participant) =>
      resolveNotifications(participant, ['SESSION_SCHEDULED', 'SESSION_REMINDER'], {
        sessionId: String(session._id),
      }),
    ),
  );

  const otherId = String(session.teacher) === userId ? session.learner : session.teacher;
  const [canceller, skill, zone] = await Promise.all([
    User.findById(userId).select('name profileImage').lean(),
    Skill.findById(session.skill).select('name').lean(),
    timeZoneOf(otherId),
  ]);
  await notify({
    user: otherId,
    type: 'SESSION_CANCELLED',
    title: withdrawn ? `${skill?.name ?? 'Session'} invite withdrawn` : `${skill?.name ?? 'Your'} session cancelled`,
    body:
      `${canceller?.name ?? 'Your partner'} ${withdrawn ? 'withdrew the invite for' : 'cancelled'} ${formatWhen(session.scheduledAt, zone)}.` +
      (reason?.trim() ? ` “${clip(reason, 90)}”` : ''),
    data: { sessionId: String(session._id), screen: 'MySessions', ...actorData(canceller) },
    // Replaces the "booked" notification if it is still on their phone.
    collapseId: `session:${String(session._id)}`,
  });
  emitToUser(String(otherId), RT.SESSION_UPDATED, { sessionId: String(session._id) });

  return session.populate(POPULATE);
}

export interface CompleteResult {
  session: SessionDoc;
  /** True once both sides have marked it done and the stats were applied. */
  fullyCompleted: boolean;
}

/**
 * Marks the session complete for the calling participant.
 *
 * Both students must confirm before the session counts. A single-sided "done" would let
 * anyone inflate their own teaching hours and unlock reviews the other person never
 * agreed happened.
 */
export async function completeSession(
  sessionId: string,
  userId: string,
): Promise<CompleteResult> {
  const session = await loadSession(sessionId);
  assertParticipant(session, userId);

  if (session.status === 'COMPLETED') return { session, fullyCompleted: true };
  if (session.status !== 'CONFIRMED') {
    // Only an accepted session happened by agreement; anything else cannot count.
    throw ApiError.conflict(
      session.status === 'SCHEDULED'
        ? 'This session was never accepted, so it cannot be marked done'
        : `This session was ${session.status.toLowerCase().replace('_', ' ')}`,
    );
  }
  if (session.scheduledAt.getTime() > Date.now()) {
    throw ApiError.badRequest('A session cannot be completed before it starts');
  }

  const already = session.completedBy.some((id) => String(id) === userId);
  // Re-confirming is a no-op rather than a second nudge to the other student.
  if (already) return { session, fullyCompleted: false };

  session.completedBy.push(new Types.ObjectId(userId));
  // Marking it done answers the invitation, the reminder and any "mark it done" nudge.
  await resolveNotifications(userId, ['SESSION_SCHEDULED', 'SESSION_REMINDER', 'SESSION_COMPLETED'], {
    sessionId: String(session._id),
  });

  const bothConfirmed = session.completedBy.length >= 2;
  if (!bothConfirmed) {
    await session.save();
    const otherId = String(session.teacher) === userId ? session.learner : session.teacher;
    const [marker, skill] = await Promise.all([
      User.findById(userId).select('name profileImage').lean(),
      Skill.findById(session.skill).select('name').lean(),
    ]);
    await notify({
      user: otherId,
      type: 'SESSION_COMPLETED',
      title: `${skill?.name ?? 'Your'} session marked done`,
      body: `${marker?.name ?? 'Your partner'} marked it done. Your confirmation opens reviews for you both.`,
      data: { sessionId: String(session._id), screen: 'SessionDetails', ...actorData(marker) },
      collapseId: `session:${String(session._id)}`,
    });
    return { session, fullyCompleted: false };
  }

  session.status = 'COMPLETED';
  session.completedAt = new Date();
  await session.save();

  await applyCompletionRewards(session);

  for (const participant of [session.teacher, session.learner]) {
    emitToUser(String(participant), RT.SESSION_UPDATED, {
      sessionId: String(session._id),
      status: 'COMPLETED',
    });
  }

  return { session, fullyCompleted: true };
}

/** Stats, points, streaks and badges applied once, when a session fully completes. */
async function applyCompletionRewards(session: SessionDoc): Promise<void> {
  const minutes = session.durationMinutes;

  await Promise.all([
    User.updateOne(
      { _id: session.teacher },
      {
        $inc: {
          'stats.sessionsTaught': 1,
          'stats.minutesTaught': minutes,
          'stats.points': POINTS.SESSION_TAUGHT,
        },
      },
    ),
    User.updateOne(
      { _id: session.learner },
      {
        $inc: {
          'stats.sessionsLearned': 1,
          'stats.minutesLearned': minutes,
          'stats.points': POINTS.SESSION_LEARNED,
        },
      },
    ),
  ]);

  await Promise.all([touchStreak(session.teacher), touchStreak(session.learner)]);
  await Promise.all([evaluateBadges(session.teacher), evaluateBadges(session.learner)]);

  const skill = await Skill.findById(session.skill).select('name').lean();
  const title = `${skill?.name ?? 'Your'} session complete`;
  const sessionKey = `session:${String(session._id)}`;
  await Promise.all([
    notify({
      user: session.teacher,
      type: 'SESSION_COMPLETED',
      title,
      body: `You earned ${POINTS.SESSION_TAUGHT} points for teaching. Reviews are open.`,
      data: { sessionId: String(session._id), screen: 'Reviews' },
      collapseId: sessionKey,
    }),
    notify({
      user: session.learner,
      type: 'SESSION_COMPLETED',
      title,
      body: `You earned ${POINTS.SESSION_LEARNED} points for learning. Reviews are open.`,
      data: { sessionId: String(session._id), screen: 'Reviews' },
      collapseId: sessionKey,
    }),
  ]);
}

export interface CalendarEntry {
  id: string;
  title: string;
  scheduledAt: string;
  endsAt: string;
  durationMinutes: number;
  status: SessionStatus;
  mode: SessionMode;
  role: 'teacher' | 'learner';
  partner: { id: string; name: string; profileImage?: string };
}

/** Calendar feed for a date window. */
export async function calendar(userId: string, from: Date, to: Date): Promise<CalendarEntry[]> {
  const uid = new Types.ObjectId(userId);
  const rows = await Session.find({
    $or: [{ teacher: uid }, { learner: uid }],
    scheduledAt: { $gte: from, $lte: to },
    // Invitations that never happened do not belong on a calendar.
    status: { $nin: ['DECLINED', 'EXPIRED'] },
  })
    .populate<{ teacher: { _id: Types.ObjectId; name: string; profileImage?: string } }>(
      'teacher',
      'name profileImage',
    )
    .populate<{ learner: { _id: Types.ObjectId; name: string; profileImage?: string } }>(
      'learner',
      'name profileImage',
    )
    .populate<{ skill: { name: string } }>('skill', 'name')
    .sort({ scheduledAt: 1 })
    .lean();

  return rows.map((row) => {
    const isTeacher = String(row.teacher._id) === userId;
    const partner = isTeacher ? row.learner : row.teacher;
    const entry: CalendarEntry = {
      id: String(row._id),
      title: `${row.skill?.name ?? 'Session'} with ${partner.name}`,
      scheduledAt: new Date(row.scheduledAt).toISOString(),
      endsAt: new Date(
        new Date(row.scheduledAt).getTime() + row.durationMinutes * 60_000,
      ).toISOString(),
      durationMinutes: row.durationMinutes,
      status: row.status,
      mode: row.mode,
      role: isTeacher ? 'teacher' : 'learner',
      partner: { id: String(partner._id), name: partner.name },
    };
    if (partner.profileImage) entry.partner.profileImage = partner.profileImage;
    return entry;
  });
}
