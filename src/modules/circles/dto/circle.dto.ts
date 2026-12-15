import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import {
  CircleBadge,
  CircleRole,
  CircleType,
} from '../../../generated/prisma/client';
import {
  AVATAR_COLORS,
  CIRCLE_BADGE,
  CIRCLE_ROLE,
  CIRCLE_TYPE,
  type CircleRoleId,
  type CircleTypeId,
} from '../../../types/circle.types';

/** The app's minutes stepper (`circles/new/challenge.tsx`): 5 to 120. */
export const CHALLENGE_MINUTES_MIN = 5;
export const CHALLENGE_MINUTES_MAX = 120;

/** The app's rename and create screens allow 40 characters. */
export const CIRCLE_NAME_MAX = 40;

const NAME_MESSAGE = 'Please give your circle a name.';

const nameField = z
  .string(NAME_MESSAGE)
  .trim()
  .min(1, NAME_MESSAGE)
  .max(
    CIRCLE_NAME_MAX,
    `Circle names can be up to ${CIRCLE_NAME_MAX} characters.`,
  );

const TYPES_TO_DB: Record<CircleTypeId, CircleType> = {
  [CIRCLE_TYPE.FAMILY]: CircleType.FAMILY,
  [CIRCLE_TYPE.GROUP]: CircleType.GROUP,
  [CIRCLE_TYPE.PARTNER]: CircleType.PARTNER,
};

/**
 * The challenge the app sends: what its `startChallenge` returns
 * (`{ id, label, rule, minutes?, startedOn, totalDays }`). Only `id` and
 * `minutes` are read (minutes kept for prayer challenges, as
 * `Circle.challengeMinutes`); the server works out the label, rule, length and
 * start day from the challenge and the caller's day, so a phone can't send
 * its own. The other keys are accepted so the app can send its object as is.
 * Unknown keys are dropped.
 */
export const circleChallengeInputSchema = z.object({
  id: z
    .string('Please pick a challenge.')
    .trim()
    .min(1, 'Please pick a challenge.')
    .max(64, 'We couldn’t find that challenge. Please pick another one.'),
  /**
   * The app's stepper: 5 to 120, in steps of 5 (any whole number in that
   * range is accepted). Stored for prayer challenges; ignored for reading.
   */
  minutes: z
    .number('Please pick how many minutes.')
    .int('Please pick how many minutes.')
    .min(
      CHALLENGE_MINUTES_MIN,
      `Please pick at least ${CHALLENGE_MINUTES_MIN} minutes.`,
    )
    .max(
      CHALLENGE_MINUTES_MAX,
      `Please pick at most ${CHALLENGE_MINUTES_MAX} minutes.`,
    )
    .optional(),
  label: z.string().max(200).optional(),
  rule: z.string().max(200).optional(),
  startedOn: z.string().max(10).optional(),
  totalDays: z.number().int().optional(),
});
export type CircleChallengeInput = z.infer<typeof circleChallengeInputSchema>;

/** POST /v1/circles: the app's `NewCircle` `{ name, type, challenge }`. */
export const createCircleSchema = z.object({
  name: nameField,
  type: z
    .enum(
      [CIRCLE_TYPE.FAMILY, CIRCLE_TYPE.GROUP, CIRCLE_TYPE.PARTNER],
      'Please pick the kind of circle: family, group or partner.',
    )
    .transform((t) => TYPES_TO_DB[t]),
  /** `null` (or left out): no challenge yet. */
  challenge: circleChallengeInputSchema.nullish().transform((c) => c ?? null),
});
export type CreateCircleInput = z.infer<typeof createCircleSchema>;

/**
 * PATCH /v1/circles/:id: rename and / or change the challenge
 * (`challenge: null` stops it). At least one of the two.
 */
export const updateCircleSchema = z
  .object({
    name: nameField.optional(),
    challenge: circleChallengeInputSchema.nullable().optional(),
  })
  .refine((b) => b.name !== undefined || b.challenge !== undefined, {
    message: 'Please send a new name or challenge.',
  });
export type UpdateCircleInput = z.infer<typeof updateCircleSchema>;

const ROLES_TO_DB: Record<CircleRoleId, CircleRole> = {
  [CIRCLE_ROLE.DOER]: CircleRole.DOER,
  [CIRCLE_ROLE.SUPPORTER]: CircleRole.SUPPORTER,
};

const ROLE_MESSAGE = 'Please pick doer or supporter.';
const roleField = z
  .enum([CIRCLE_ROLE.DOER, CIRCLE_ROLE.SUPPORTER], ROLE_MESSAGE)
  .transform((r) => ROLES_TO_DB[r]);

/** POST /v1/invites/:code/accept: how you join (the app's accept screen). */
export const acceptInviteSchema = z.object({ role: roleField });
export type AcceptInviteInput = z.infer<typeof acceptInviteSchema>;

/**
 * PATCH /v1/circles/:id/members/:memberId: a member's role and / or badge.
 * `badge` is `"admin"` or `null` (a plain member); ownership only moves when
 * the owner leaves.
 */
export const updateMemberSchema = z
  .object({
    role: roleField.optional(),
    badge: z
      .enum([CIRCLE_BADGE.ADMIN], 'Please send "admin" or null.')
      .nullable()
      .optional()
      .transform((b) =>
        b === undefined ? undefined : b === null ? null : CircleBadge.ADMIN,
      ),
  })
  .refine((b) => b.role !== undefined || b.badge !== undefined, {
    message: 'Please send a new role or badge.',
  });
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;

const switchField = z.boolean('Please send true or false.').optional();

/**
 * PATCH /v1/circles/:id/me/notifications: the caller's own switches, in the
 * app's `notify` shape. Send only the ones that change.
 */
export const circleNotifySchema = z
  .object({
    finishes: switchField,
    nudges: switchField,
    evening: switchField,
  })
  .refine(
    (b) =>
      b.finishes !== undefined ||
      b.nudges !== undefined ||
      b.evening !== undefined,
    { message: 'Please send at least one switch.' },
  );
export type CircleNotifyInput = z.infer<typeof circleNotifySchema>;

// ─── Swagger shapes (documentation only; the types are in src/types/circle.types.ts) ──

export class CircleChallengeInputDto {
  @ApiProperty({
    example: 'prayer-21',
    description: 'A challenge id from GET /challenges',
  })
  id!: string;

  @ApiPropertyOptional({
    example: 30,
    description:
      'Daily prayer minutes picked in the app (5–120). Kept for prayer challenges and used in `minutes` and the rule; ignored for reading challenges. Left out: the challenge’s default.',
  })
  minutes?: number;

  @ApiPropertyOptional({ description: 'Ignored: the server sets it' })
  label?: string;

  @ApiPropertyOptional({ description: 'Ignored: the server sets it' })
  rule?: string;

  @ApiPropertyOptional({ description: 'Ignored: the server sets it' })
  startedOn?: string;

  @ApiPropertyOptional({ description: 'Ignored: the server sets it' })
  totalDays?: number;
}

export class CreateCircleBodyDto {
  @ApiProperty({ example: 'Adeyemi family', maxLength: CIRCLE_NAME_MAX })
  name!: string;

  @ApiProperty({ enum: Object.values(CIRCLE_TYPE), example: 'family' })
  type!: string;

  @ApiProperty({ type: CircleChallengeInputDto, nullable: true })
  challenge!: CircleChallengeInputDto | null;
}

export class UpdateCircleBodyDto {
  @ApiPropertyOptional({ example: 'Adeyemi home', maxLength: CIRCLE_NAME_MAX })
  name?: string;

  @ApiPropertyOptional({
    type: CircleChallengeInputDto,
    nullable: true,
    description:
      'The same challenge id keeps its start day (the app’s "restart" with new minutes); another id starts today; null stops it',
  })
  challenge?: CircleChallengeInputDto | null;
}

export class CircleNotifyDto {
  @ApiProperty({ example: true, description: 'Someone finished today' })
  finishes!: boolean;

  @ApiProperty({ example: true, description: 'Someone nudged me' })
  nudges!: boolean;

  @ApiProperty({ example: false, description: 'The 8 PM "your turn" reminder' })
  evening!: boolean;
}

export class CircleNotifyBodyDto {
  @ApiPropertyOptional({ example: false })
  finishes?: boolean;

  @ApiPropertyOptional({ example: true })
  nudges?: boolean;

  @ApiPropertyOptional({ example: true })
  evening?: boolean;
}

export class CircleChallengeDto {
  @ApiProperty({ example: 'prayer-21' })
  id!: string;

  @ApiProperty({ example: '21 Days of Prayer' })
  label!: string;

  @ApiProperty({ example: 'Pray 30 min daily' })
  rule!: string;

  @ApiPropertyOptional({ example: 30, description: 'Prayer challenges only' })
  minutes?: number;

  @ApiProperty({ example: '2026-12-15' })
  startedOn!: string;

  @ApiProperty({ example: 21 })
  totalDays!: number;
}

export class CircleMemberDto {
  @ApiProperty({
    description: 'The member’s user id (the app maps its own to "me")',
  })
  id!: string;

  @ApiProperty({ example: 'Bisi' })
  name!: string;

  @ApiProperty({ enum: AVATAR_COLORS, example: 'green' })
  color!: string;

  @ApiProperty({ enum: Object.values(CIRCLE_ROLE), example: 'doer' })
  role!: string;

  @ApiPropertyOptional({ enum: Object.values(CIRCLE_BADGE), example: 'owner' })
  badge?: string;

  @ApiProperty({
    example: false,
    description: 'Always false until boards (4.6)',
  })
  doneToday!: boolean;

  @ApiProperty({ example: '', description: 'Always "" until boards (4.6)' })
  detail!: string;
}

class StoodInGapDto {
  @ApiProperty({ example: '', description: 'Always "": no note is kept' })
  note!: string;

  @ApiProperty({
    example: '2026-12-15',
    description: 'The day covered (your calendar)',
  })
  date!: string;
}

export class PartnerInfoDto {
  @ApiProperty({ description: 'The other member’s id, "" while alone' })
  partnerId!: string;

  @ApiProperty({ example: 9, description: 'The shared streak' })
  streak!: number;

  @ApiProperty({ example: '', description: 'Always "" (hide the focus card)' })
  focus!: string;

  @ApiProperty({ type: [String], example: ['Bible', 'Prayer · 25 min'] })
  todayTracks!: string[];

  @ApiPropertyOptional({
    type: StoodInGapDto,
    description:
      'Your partner stood in the gap for you on your today or yesterday',
  })
  stoodInGap?: StoodInGapDto;
}

class GapsHelpDto {
  @ApiProperty({
    type: [String],
    description: 'User ids you stood in the gap for, on their today',
  })
  coveredToday!: string[];

  @ApiProperty({ example: 1 })
  leftThisWeek!: number;
}

export class CircleDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Adeyemi family' })
  name!: string;

  @ApiProperty({ enum: Object.values(CIRCLE_TYPE), example: 'family' })
  type!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'LAMBA-7Q2K',
    description:
      'The live invite code, shown to every member; null when it expired (an owner or admin renews it)',
  })
  inviteCode!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-12-22',
    description: 'The code’s last day, on your calendar; null with no code',
  })
  inviteExpiresOn!: string | null;

  @ApiProperty({ example: 12, description: '12, or 2 for partner circles' })
  maxMembers!: number;

  @ApiProperty({ example: 1 })
  standInGapPerWeek!: number;

  @ApiProperty({ type: CircleChallengeDto, nullable: true })
  challenge!: CircleChallengeDto | null;

  @ApiProperty({ type: [CircleMemberDto], description: 'Oldest member first' })
  members!: CircleMemberDto[];

  @ApiProperty({ type: [Object], example: [], description: '[] until 4.8' })
  testimonies!: unknown[];

  @ApiProperty({ type: [Object], example: [], description: '[] until 4.8' })
  requests!: unknown[];

  @ApiProperty({
    type: PartnerInfoDto,
    nullable: true,
    description: 'Partner circles only',
  })
  partner!: PartnerInfoDto | null;

  @ApiProperty({
    type: CircleNotifyDto,
    description: 'The caller’s own switches',
  })
  notify!: CircleNotifyDto;

  @ApiProperty({
    type: [String],
    description: 'User ids you nudged in this circle today (your calendar)',
  })
  nudgedToday!: string[];

  @ApiProperty({ type: GapsHelpDto })
  gaps!: GapsHelpDto;
}

export class CircleResponseDto {
  @ApiProperty({ type: CircleDto })
  data!: CircleDto;
}

export class CircleListResponseDto {
  @ApiProperty({ type: [CircleDto], description: 'Oldest first' })
  data!: CircleDto[];
}

export class CircleNotifyResponseDto {
  @ApiProperty({ type: CircleNotifyDto })
  data!: CircleNotifyDto;
}

export class AcceptInviteBodyDto {
  @ApiProperty({ enum: Object.values(CIRCLE_ROLE), example: 'doer' })
  role!: string;
}

export class UpdateMemberBodyDto {
  @ApiPropertyOptional({
    enum: Object.values(CIRCLE_ROLE),
    example: 'supporter',
  })
  role?: string;

  @ApiPropertyOptional({
    enum: [CIRCLE_BADGE.ADMIN],
    nullable: true,
    example: 'admin',
    description:
      'Owner only. "admin" makes them an admin; null makes them a plain member',
  })
  badge?: string | null;
}

export class InviteOwnerDto {
  @ApiProperty({ example: 'Tobi Adeyemi' })
  name!: string;

  @ApiProperty({ enum: AVATAR_COLORS, example: 'green' })
  color!: string;
}

export class InvitePreviewDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'LAMBA-7Q2K' })
  code!: string;

  @ApiProperty({ example: 'Adeyemi family' })
  name!: string;

  @ApiProperty({ enum: Object.values(CIRCLE_TYPE), example: 'family' })
  type!: string;

  @ApiProperty({ example: 4 })
  memberCount!: number;

  @ApiProperty({ example: 12 })
  maxMembers!: number;

  @ApiProperty({ example: false })
  full!: boolean;

  @ApiProperty({ example: false, description: 'You are already in it' })
  isMember!: boolean;

  @ApiProperty({ type: CircleChallengeDto, nullable: true })
  challenge!: CircleChallengeDto | null;

  @ApiProperty({ type: InviteOwnerDto, nullable: true })
  owner!: InviteOwnerDto | null;

  @ApiProperty({ example: '2026-12-22' })
  expiresOn!: string;
}

export class InvitePreviewResponseDto {
  @ApiProperty({ type: InvitePreviewDto })
  data!: InvitePreviewDto;
}
