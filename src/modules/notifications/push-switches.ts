import type { CircleSwitch, GlobalSwitch } from './notification-kinds';

/** Why a row was `SKIPPED` (stored in `PushOutbox.error`). */
export type PushSkipReason =
  'SWITCHED_OFF' | 'CIRCLE_SWITCHED_OFF' | 'NOT_A_MEMBER' | 'NO_DEVICE';

export type MemberSwitches = {
  leftAt: Date | null;
  circle: { deletedAt: Date | null };
} & Record<CircleSwitch, boolean>;

/** Why this push mustn't go, or `null` to send it. No `Preferences` row = the defaults (on). */
export function skipReason(
  globalSwitch: GlobalSwitch | null,
  circleSwitch: CircleSwitch | null,
  row: { circleId: string | null },
  prefs: Partial<Record<GlobalSwitch, boolean>> | undefined,
  member: MemberSwitches | undefined,
  tokens: string[],
): PushSkipReason | null {
  if (globalSwitch && prefs && prefs[globalSwitch] === false) {
    return 'SWITCHED_OFF';
  }
  if (row.circleId) {
    if (!member || member.leftAt || member.circle.deletedAt) {
      return 'NOT_A_MEMBER';
    }
    if (circleSwitch && !member[circleSwitch]) return 'CIRCLE_SWITCHED_OFF';
  }
  if (!tokens.length) return 'NO_DEVICE';
  return null;
}
