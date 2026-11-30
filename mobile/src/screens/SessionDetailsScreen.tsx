import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useCallback, useEffect, useRef } from 'react';
import { Alert, Linking, View } from 'react-native';
import { sessions as sessionsApi } from '../api/endpoints';
import { RT, onEvent } from '../api/socket';
import {
  Avatar,
  Banner,
  Body,
  Button,
  Caption,
  Card,
  Chip,
  Divider,
  ErrorView,
  LoadingView,
  Row,
  Screen,
  Title,
} from '../components/ui';
import { useAction, useAsync } from '../hooks/useAsync';
import { useAuth } from '../store/auth';
import { useTheme } from '../theme';
import { formatDuration, formatSessionWhen, proposerOf, statusLabel, statusTone } from '../utils/format';
import type { RootStackParamList } from '../navigation/types';
import { haptics } from '../haptics';

/**
 * One session, and whatever it needs from you next.
 *
 * A session starts as an invitation, the way a learning request does: one student
 * proposes a time and the other answers it with Accept, Decline, or Suggest another time
 * (which turns it round, so the first student answers). Only an accepted session goes in
 * the diary, gets reminders and can be marked done.
 */
export function SessionDetailsScreen() {
  const t = useTheme();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { sessionId } = useRoute<RouteProp<RootStackParamList, 'SessionDetails'>>().params;
  const { user } = useAuth();

  const state = useAsync(async () => sessionsApi.get(sessionId), [sessionId]);
  const refresh = state.refresh;

  // Back from suggesting a new time, and whenever the other student answers, it updates
  // quietly in place. The first focus is the initial load itself, so it is skipped.
  const focusedOnce = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedOnce.current) refresh();
      focusedOnce.current = true;
    }, [refresh]),
  );
  useEffect(
    () =>
      onEvent<{ sessionId?: string }>(RT.SESSION_UPDATED, (payload) => {
        if (payload?.sessionId === sessionId) refresh();
      }),
    [sessionId, refresh],
  );

  const accept = useAction(async () => {
    await sessionsApi.confirm(sessionId);
    haptics.success();
    state.refresh();
  });

  const decline = useAction(async () => {
    await sessionsApi.decline(sessionId);
    haptics.reject();
    state.refresh();
  });

  const complete = useAction(async () => {
    const result = await sessionsApi.complete(sessionId);
    state.refresh();
    // Finishing a session together is an achievement; marking your half is a plain success.
    if (result.fullyCompleted) haptics.achievement();
    else haptics.success();
    if (result.fullyCompleted) {
      Alert.alert('Session complete', 'You can now leave a rating.', [
        { text: 'Later', style: 'cancel' },
        {
          text: 'Rate now',
          onPress: () =>
            navigation.navigate('WriteReview', {
              sessionId,
              revieweeName: partnerName,
            }),
        },
      ]);
    } else {
      Alert.alert('Marked as done', result.message);
    }
    return result;
  });

  const cancel = useAction(async (reason: string) => {
    await sessionsApi.cancel(sessionId, reason);
    haptics.reject();
    state.refresh();
  });

  if (state.loading) return <LoadingView />;
  if (state.error || !state.data) {
    return <ErrorView message={state.error ?? 'Session not found'} onRetry={state.reload} />;
  }

  const session = state.data;
  const isTeacher = session.teacher._id === user?.id;
  const partner = isTeacher ? session.learner : session.teacher;
  const partnerName = partner.name;
  const first = partnerName.split(' ')[0] ?? partnerName;

  const hasStarted = new Date(session.scheduledAt).getTime() <= Date.now();
  const invitation = session.status === 'SCHEDULED';
  const confirmed = session.status === 'CONFIRMED';
  const iProposed = invitation && String(proposerOf(session)) === user?.id;
  const myTurn = invitation && !iProposed && !hasStarted;
  const alreadyMarkedDone = session.completedBy?.some((id) => String(id) === user?.id) ?? false;
  const declinedByMe = session.status === 'DECLINED' && String(session.cancelledBy) === user?.id;

  function suggestTime() {
    navigation.navigate('ScheduleSession', { partnerId: partner._id, partnerName, sessionId });
  }

  function confirmDecline() {
    haptics.warn();
    Alert.alert(`Decline ${first}'s invite?`, `${first} will be told you can't make it.`, [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Suggest another time', onPress: suggestTime },
      { text: 'Decline', style: 'destructive', onPress: () => void decline.run() },
    ]);
  }

  function confirmCancel() {
    haptics.warn();
    const withdrawing = invitation;
    Alert.alert(
      withdrawing ? 'Withdraw this invite?' : 'Cancel this session?',
      `${first} will be notified.`,
      [
        { text: 'Keep it', style: 'cancel' },
        {
          text: withdrawing ? 'Withdraw' : 'Cancel session',
          style: 'destructive',
          onPress: () => void cancel.run(withdrawing ? 'Invite withdrawn' : 'Cancelled by the other student'),
        },
      ],
    );
  }

  const actionError = accept.error ?? decline.error ?? complete.error ?? cancel.error;
  const busy = accept.pending || decline.pending || complete.pending || cancel.pending;

  // The chip says where things stand from your side.
  const chip = invitation
    ? iProposed
      ? { label: `Waiting for ${first}`, tone: 'warning' as const }
      : { label: 'Invitation', tone: 'primary' as const }
    : { label: statusLabel(session.status), tone: statusTone(session.status) };

  return (
    <Screen scroll refreshing={state.refreshing} onRefresh={state.refresh}>
      <Row style={{ justifyContent: 'space-between', marginBottom: t.spacing.md }}>
        <Chip label={chip.label} tone={chip.tone} />
        <Chip
          label={session.mode === 'ONLINE' ? 'Online' : 'In person'}
          icon={session.mode === 'ONLINE' ? 'videocam-outline' : 'location-outline'}
        />
      </Row>

      <Title>{session.skill?.name ?? 'Session'}</Title>
      <Body muted style={{ marginTop: 4 }}>
        {isTeacher ? `You are teaching ${partnerName}` : `${partnerName} is teaching you`}
      </Body>

      {actionError ? <Banner tone="danger" text={actionError} /> : null}

      {myTurn ? (
        <Banner tone="primary" text={`${first} suggested this time. Accept it, or suggest one that suits you better.`} />
      ) : null}
      {iProposed && !hasStarted ? (
        <Banner tone="warning" text={`Waiting for ${first} to accept. You'll get a notification when they answer.`} />
      ) : null}

      <Card style={{ marginTop: t.spacing.lg }}>
        <Row gap={t.spacing.md}>
          <Ionicons name="time-outline" size={19} color={t.colors.primary} />
          <View style={{ flex: 1 }}>
            <Body>{formatSessionWhen(session.scheduledAt)}</Body>
            <Caption>{formatDuration(session.durationMinutes)}</Caption>
          </View>
        </Row>

        <Divider />

        <Row gap={t.spacing.md}>
          <Avatar name={partner.name} uri={partner.profileImage} size={38} />
          <View style={{ flex: 1 }}>
            <Body>{partner.name}</Body>
            <Caption>{isTeacher ? 'Your student' : 'Your teacher'}</Caption>
          </View>
          <Chip
            label="Profile"
            onPress={() => navigation.navigate('StudentProfile', { userId: partner._id })}
          />
        </Row>

        {session.mode === 'ONLINE' && session.meetingLink ? (
          <>
            <Divider />
            <Row gap={t.spacing.md}>
              <Ionicons name="link-outline" size={19} color={t.colors.primary} />
              <View style={{ flex: 1 }}>
                <Body small numberOfLines={1}>
                  {session.meetingLink}
                </Body>
                <Caption>Meeting link</Caption>
              </View>
              <Chip
                label="Join"
                tone="primary"
                onPress={() => {
                  // Opening an external link can fail on a device with no browser
                  // configured; surface that rather than silently doing nothing.
                  void Linking.openURL(session.meetingLink as string).catch(() =>
                    Alert.alert('Could not open the link', session.meetingLink ?? ''),
                  );
                }}
              />
            </Row>
          </>
        ) : null}

        {session.mode === 'OFFLINE' && session.location ? (
          <>
            <Divider />
            <Row gap={t.spacing.md}>
              <Ionicons name="location-outline" size={19} color={t.colors.primary} />
              <View style={{ flex: 1 }}>
                <Body small>{session.location}</Body>
                <Caption>Where to meet</Caption>
              </View>
            </Row>
          </>
        ) : null}

        {session.notes ? (
          <>
            <Divider />
            <View>
              <Caption>Notes</Caption>
              <Body small style={{ marginTop: 3 }}>
                {session.notes}
              </Body>
            </View>
          </>
        ) : null}
      </Card>

      {session.status === 'CANCELLED' ? (
        <Banner
          tone="danger"
          text={session.cancelReason ? `Cancelled: ${session.cancelReason}` : 'This session was cancelled.'}
        />
      ) : null}
      {session.status === 'DECLINED' ? (
        <Banner
          tone="neutral"
          text={
            declinedByMe
              ? 'You declined this invite.'
              : `${first} can't make this time${session.cancelReason ? `: "${session.cancelReason}"` : '.'} You could suggest another one.`
          }
        />
      ) : null}
      {session.status === 'EXPIRED' || (invitation && hasStarted) ? (
        <Banner tone="neutral" text="Nobody answered this invite before it was due to start, so it expired." />
      ) : null}

      {confirmed && hasStarted && alreadyMarkedDone ? (
        <Banner tone="primary" text={`Waiting for ${first} to confirm the session happened.`} />
      ) : null}

      <View style={{ marginTop: t.spacing.xl, gap: t.spacing.md }}>
        {/* Your turn to answer an invitation. */}
        {myTurn ? (
          <>
            <Button
              label="Accept"
              variant="success"
              icon="checkmark-circle"
              onPress={() => void accept.run()}
              loading={accept.pending}
              disabled={busy}
            />
            <Button
              label="Suggest another time"
              variant="secondary"
              icon="calendar-outline"
              onPress={suggestTime}
              disabled={busy}
            />
            <Button label="Decline" variant="ghost" onPress={confirmDecline} disabled={busy} haptic={null} />
          </>
        ) : null}

        {/* Waiting on them. */}
        {iProposed && !hasStarted ? (
          <>
            <Button
              label="Change the time"
              variant="secondary"
              icon="calendar-outline"
              onPress={suggestTime}
              disabled={busy}
            />
            <Button label="Withdraw invite" variant="ghost" onPress={confirmCancel} disabled={busy} haptic={null} />
          </>
        ) : null}

        {/* Agreed. */}
        {confirmed && hasStarted && !alreadyMarkedDone ? (
          <Button
            label="Mark as completed"
            icon="checkmark-done-outline"
            onPress={() => void complete.run()}
            loading={complete.pending}
            disabled={busy}
          />
        ) : null}

        {session.status === 'COMPLETED' ? (
          <Button
            label="Leave a rating"
            icon="star-outline"
            onPress={() =>
              navigation.navigate('WriteReview', { sessionId, revieweeName: partnerName })
            }
          />
        ) : null}

        {confirmed ? (
          <>
            {!hasStarted ? (
              <Button
                label="Suggest a new time"
                variant="secondary"
                icon="calendar-outline"
                onPress={suggestTime}
                disabled={busy}
              />
            ) : null}
            <Button label="Cancel session" variant="ghost" onPress={confirmCancel} disabled={busy} haptic={null} />
          </>
        ) : null}

        {/* Didn't happen: start again with the same person. */}
        {session.status === 'DECLINED' || session.status === 'EXPIRED' ? (
          <Button
            label="Propose another session"
            variant="secondary"
            icon="calendar-outline"
            onPress={() => navigation.navigate('ScheduleSession', { partnerId: partner._id, partnerName })}
          />
        ) : null}
      </View>

      <View style={{ height: t.spacing.xl }} />
    </Screen>
  );
}
