/**
 * Mail that arrives while an agent is mid-turn.
 *
 * The inbox nudge is typed only once the agent is idle (docs/message-queue.md),
 * so an agent in a 15-20 minute turn saw new mail only at the end of it: a
 * backlog of 6-8 messages, one of them a "cancel" for the very work it was
 * finishing. This puts a short note on the steer lane instead (control.ts:
 * additionalContext on the next PostToolUse/UserPromptSubmit), which reaches a
 * busy agent within one tool call and never types into its terminal.
 *
 * One note per agent: mail that arrives before the note is delivered is added
 * to it, not queued behind it. At Stop the note is taken back (the idle nudge
 * lists the same mail). No electron import: unit-tested with fakes.
 */
import { INBOX_RULES, nudgeLine, nudgeOrder, type NudgeMail } from '../shared/hiveNudge';

/** The steer key the coalesced mail note is queued under. */
export const MAIL_STEER_KEY = 'hive-mail';

/** At most this many messages are named; the inbox has the rest. */
const MAX_NAMED = 10;

export interface SteerLane {
  steer(id: string, text: string, key?: string): void;
  hasSteer(id: string, key: string): boolean;
  dropSteer(id: string, key: string): void;
}

/** The note: what arrived (oldest first) and when to look at it. */
export function mailSteerText(mail: ReadonlyArray<NudgeMail>): string {
  const ordered = nudgeOrder(mail);
  const named = ordered.slice(0, MAX_NAMED).map((m, i) => `${i + 1}) ${nudgeLine(m)}`).join('; ');
  const more = ordered.length > MAX_NAMED ? `; +${ordered.length - MAX_NAMED} more` : '';
  return `New hive mail arrived in your inbox while you were working, oldest first: ${named}${more}. `
    + 'Check it before continuing if it may change what you are doing (a cancel, a correction, a new priority); '
    + `otherwise finish your current step first. ${INBOX_RULES}`;
}

/** Hook events that show an agent inside a turn, and ones that end it. */
const TURN_START = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse']);
const TURN_END = new Set(['Stop', 'SessionStart', 'SessionEnd']);

export class MailSteer {
  /** Per agent, the mail its pending note names (`hint`: the sender's own label). */
  private pending = new Map<string, Array<NudgeMail & { hint?: string }>>();
  private inTurn = new Set<string>();

  constructor(private lane: SteerLane) {}

  /** Every hook boundary (HookServer's onEvent): tracks who is mid-turn. An
   *  engine without hooks never reads as mid-turn; it could not take a steer. */
  noteHook(agentId: string | undefined, event: string): void {
    if (!agentId) return;
    if (TURN_START.has(event)) this.inTurn.add(agentId);
    else if (TURN_END.has(event)) { this.inTurn.delete(agentId); this.onTurnEnd(agentId); }
  }

  isMidTurn(agentId: string): boolean {
    return this.inTurn.has(agentId);
  }

  /** A message was delivered to these agents' inboxes. */
  onDelivered(msg: NudgeMail & { from?: string; agent_id_hint?: string }, delivered: readonly string[]): void {
    for (const t of delivered) {
      if (!t || t === msg.from || !this.inTurn.has(t)) continue;
      // The last note was delivered (or taken back): start a fresh list.
      let list = this.lane.hasSteer(t, MAIL_STEER_KEY) ? (this.pending.get(t) ?? []) : [];
      // A message it replaces (by router id or the sender's own label) was
      // filed by the router: do not keep pointing at it.
      if (msg.supersedes) {
        list = list.filter((m) => !(m.from === msg.from && (m.id === msg.supersedes || m.hint === msg.supersedes)));
      }
      if (!list.some((m) => m.id === msg.id)) {
        list.push({
          id: msg.id, from: msg.from, act: msg.act, subject: msg.subject, created_at: msg.created_at,
          ...(msg.supersedes ? { supersedes: msg.supersedes } : {}),
          ...(msg.agent_id_hint ? { hint: msg.agent_id_hint } : {})
        });
      }
      this.pending.set(t, list);
      this.lane.steer(t, mailSteerText(list), MAIL_STEER_KEY);
    }
  }

  /** The agent's turn ended: the idle nudge takes it from here. */
  private onTurnEnd(agentId: string): void {
    this.pending.delete(agentId);
    this.lane.dropSteer(agentId, MAIL_STEER_KEY);
  }
}
