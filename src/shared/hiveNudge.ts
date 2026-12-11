/**
 * The inbox-wake nudge — the text queued for an agent that has unread hive mail,
 * and the predicate the message queue uses to keep only one of them pending.
 *
 * The nudge is QUEUED the moment fresh mail is seen but TYPED only once the agent
 * is idle and off cooldown, and it survives a renderer reload in the persisted
 * queue. By the time it lands, the agent has often already drained that mail and
 * filed it under `inbox/.done/` — so the nudge arrives against an inbox the agent
 * itself just emptied.
 */

import { stripTerminalControls } from './ptySubmit';

/** The fixed head of every nudge; the ids that follow differ per nudge. */
const NUDGE_HEAD = 'You have new hive inbox message(s)';

/** One pending message as the nudge names it. */
export interface NudgeMail {
  id: string;
  from?: string;
  act?: string;
  subject?: string;
  created_at?: string;
  /** The earlier message this one replaces, when the sender said so. */
  supersedes?: string;
}

/**
 * How an agent works its inbox. Said in the nudge, the mid-turn mail note and
 * the agent-facing protocol (messages.md), so all three agree.
 *
 * Seen live: a "cancel X" was read after the "do X" it cancelled had been
 * finished and approved, and the agent "cancelled" it by deleting the branch
 * and reverting the merge. Order alone does not stop that, so the rule that a
 * cancel never undoes finished work unasked is spelled out.
 */
export const INBOX_RULES =
  'Work the messages oldest first (file names sort in send order; list the folder with `ls`, since Glob/Grep skip it). '
  + 'A later message from the same sender or thread that contradicts an earlier one wins; one with `supersedes` replaces the message it names. '
  + 'A cancel or stop NEVER undoes work that is already finished or approved (no deleting branches, reverting merges or discarding results): '
  + 'stop what is still in progress and ask the sender before undoing anything.';

/** At most this many messages are listed; the inbox folder has the rest. */
const NUDGE_LIST_MAX = 12;

/** A field another agent wrote, made safe to type into a terminal: control
 *  characters out (ptySubmit.ts), whitespace collapsed, length capped. */
const oneLine = (s: string | undefined, max: number): string => {
  const t = stripTerminalControls(String(s ?? '')).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Pending mail in reading order: by id, which the router mints in send order. */
export function nudgeOrder(mail: ReadonlyArray<string | NudgeMail>): NudgeMail[] {
  return mail
    .map((m) => (typeof m === 'string' ? { id: m } : m))
    .filter((m) => !!m.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One message as a list entry: id · from · act · "subject" · created_at. */
export function nudgeLine(m: NudgeMail): string {
  const bits = [oneLine(m.id, 128)];
  if (m.from) bits.push(`from ${oneLine(m.from, 60)}`);
  if (m.act) bits.push(oneLine(m.act, 20));
  if (m.subject) bits.push(`"${oneLine(m.subject, 80).replace(/"/g, "'")}"`);
  if (m.created_at) bits.push(oneLine(m.created_at, 40));
  if (m.supersedes) bits.push(`supersedes ${oneLine(m.supersedes, 128)}`);
  return bits.join(' · ');
}

/**
 * Build the nudge, listing the messages that prompted it oldest first, with the
 * rules for working them.
 *
 * The list is NOT the whole work list: an agent that has a nudge suppressed by
 * the one-pending rule below still finds its mail by reading the directory, so
 * the text keeps the pending inbox authoritative. The ids also let an agent tell
 * "I already handled this last turn" (the id sits in `inbox/.done/`) from "the
 * harness woke me for nothing". One line: it is typed into a terminal.
 */
export function inboxNudgeText(mail: ReadonlyArray<string | NudgeMail>): string {
  const ordered = nudgeOrder(mail);
  const shown = ordered.slice(0, NUDGE_LIST_MAX).map((m, i) => `${i + 1}) ${nudgeLine(m)}`);
  const more = ordered.length > NUDGE_LIST_MAX ? `; +${ordered.length - NUDGE_LIST_MAX} more in the folder` : '';
  const named = shown.length ? `, oldest first: ${shown.join('; ')}${more}` : '';
  return `${NUDGE_HEAD}${named}. ${INBOX_RULES} Move each handled message to inbox/.done/ (a done or refuse reply with in_reply_to files it for you; an agree or a question does not). Your inbox directory is authoritative: work everything still pending in it, and if a named id is already in inbox/.done/ you handled it on an earlier turn and can ignore that one. Act autonomously; only message god if you genuinely need a decision.`;
}

/**
 * Is this queued text an inbox-wake nudge?
 *
 * Matches the fixed head only, since every nudge carries different ids — the
 * point is to recognise the COMMAND, not one instance of it. Mirrors
 * `isCompactionCommand`, and the queue's one-pending rule leans on it the same way.
 */
export function isInboxNudge(text: string): boolean {
  return text.trim().startsWith(NUDGE_HEAD);
}

/**
 * Where a new message goes in an agent's queue: at the end, except that a
 * person's message goes ahead of a pending inbox nudge. The nudge only says
 * "read your inbox", which is as true after the person's turn as before it,
 * while the person is waiting on theirs. A nudge released with "send now"
 * keeps its place.
 */
export function queueInsertIndex(
  queued: ReadonlyArray<{ text: string; manual?: boolean }>,
  automatic: boolean
): number {
  if (automatic) return queued.length;
  const nudgeAt = queued.findIndex((m) => isInboxNudge(m.text) && !m.manual);
  return nudgeAt < 0 ? queued.length : nudgeAt;
}
