import { emailField } from '../../auth/dto/auth.dto';
import { newUserData } from '../../auth/new-user';
import type { CryptoService } from '../../../common/crypto/crypto.service';
import {
  checkPasswordStrength,
  hashPassword,
} from '../../../common/utils/password';
import { ActorType, StaffRole } from '../../../generated/prisma/enums';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { SessionService } from '../../auth/session.service';
import { newStaffSetupCode } from '../auth/setup-code';

/**
 * Makes someone staff from the command line (`npm run admin:create`): the
 * first SUPER_ADMIN, before anyone can do it in the panel, and the way back
 * in for a staff member who lost their authenticator (`--reset-totp`).
 */
export interface CreateStaffInput {
  email: string;
  role: StaffRole;
  /** Only to create a new account: its name and password. */
  name?: string;
  password?: string;
  /** Clear two-factor (set up again at next sign-in) and end their sessions. */
  resetTotp?: boolean;
  /** Default now (tests pin it). */
  now?: Date;
}

export interface CreateStaffResult {
  userId: string;
  created: boolean;
  previousRole: StaffRole | null;
  role: StaffRole;
  totpReset: boolean;
  /**
   * The one-time setup code (Phase 5 review), when two-factor isn't on (a new account, a
   * promotion, or `--reset-totp`): print it once; they enter it with their first code.
   * Null when two-factor is already on.
   */
  setupCode: string | null;
  setupCodeExpiresAt: Date | null;
}

export class CreateStaffError extends Error {}

export async function createStaff(
  deps: {
    prisma: PrismaService;
    crypto: CryptoService;
    /** Needed for `resetTotp` (ends their sessions). */
    sessions?: SessionService;
  },
  input: CreateStaffInput,
): Promise<CreateStaffResult> {
  const parsedEmail = emailField.safeParse(input.email);
  if (!parsedEmail.success) {
    throw new CreateStaffError('Please give a valid --email.');
  }
  const email = parsedEmail.data;
  const { prisma } = deps;

  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true, staffRole: true, totpEnabledAt: true },
  });

  let userId: string;
  let created = false;
  if (existing) {
    userId = existing.id;
  } else {
    const name = input.name?.trim();
    if (!name) {
      throw new CreateStaffError(
        `No account uses ${email}. To create one, give --name and type a password when asked.`,
      );
    }
    if (!input.password) {
      throw new CreateStaffError('A password is needed to create the account.');
    }
    const weak = checkPasswordStrength(input.password, { email, name });
    if (weak) throw new CreateStaffError(weak);
    const data = newUserData(deps.crypto, {
      email,
      name,
      passwordHash: await hashPassword(input.password),
    });
    await prisma.user.create({ data, select: { id: true } });
    userId = data.id;
    created = true;
  }

  const resetTotp = !!input.resetTotp;
  // Two-factor not on (new, never set up, or reset now): a new one-time setup code, which
  // replaces any earlier one. Without it, the password alone could enrol an authenticator.
  const setup =
    resetTotp || !existing?.totpEnabledAt
      ? newStaffSetupCode(input.now ?? new Date())
      : null;
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        staffRole: input.role,
        ...(resetTotp ? { totpSecretEnc: null, totpEnabledAt: null } : {}),
        ...(setup && {
          totpSetupCodeHash: setup.hash,
          totpSetupCodeExpiresAt: setup.expiresAt,
        }),
      },
    });
    await tx.auditLog.create({
      data: {
        actorType: ActorType.SYSTEM,
        actorId: null,
        action: 'staff.role-set',
        targetType: 'user',
        targetId: userId,
        meta: {
          via: 'admin:create',
          created,
          from: existing?.staffRole ?? null,
          to: input.role,
          totpReset: resetTotp,
          setupCodeIssued: setup !== null,
        },
      },
    });
  });

  // A lost authenticator: whoever holds it must not keep a session either.
  if (resetTotp && deps.sessions) await deps.sessions.revokeAll(userId);

  return {
    userId,
    created,
    previousRole: existing?.staffRole ?? null,
    role: input.role,
    totpReset: resetTotp,
    setupCode: setup?.code ?? null,
    setupCodeExpiresAt: setup?.expiresAt ?? null,
  };
}

export interface CreateStaffArgs {
  email?: string;
  name?: string;
  role: StaffRole;
  resetTotp: boolean;
  help: boolean;
}

/** `--email a@b.c [--name "Ada"] [--role SUPER_ADMIN] [--reset-totp]`. */
export function parseCreateStaffArgs(argv: readonly string[]): CreateStaffArgs {
  const args: CreateStaffArgs = {
    role: StaffRole.SUPER_ADMIN,
    resetTotp: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith('--')) {
        throw new CreateStaffError(`${flag} needs a value.`);
      }
      return v;
    };
    switch (flag) {
      case '--email':
        args.email = value();
        break;
      case '--name':
        args.name = value();
        break;
      case '--role': {
        const role = value().toUpperCase();
        if (!(Object.values(StaffRole) as string[]).includes(role)) {
          throw new CreateStaffError(
            `--role must be one of ${Object.values(StaffRole).join(', ')}.`,
          );
        }
        args.role = role as StaffRole;
        break;
      }
      case '--reset-totp':
        args.resetTotp = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new CreateStaffError(`Unknown option ${flag}.`);
    }
  }
  return args;
}

export const CREATE_STAFF_USAGE = `Usage: npm run admin:create -- --email <email> [--name "<name>"] [--role SUPER_ADMIN|MODERATOR|CONTENT_EDITOR|SUPPORT] [--reset-totp]

  Makes an existing account staff (default role SUPER_ADMIN). If no account
  uses the email, give --name too: the password is read from standard input
  (typed, hidden, or piped), never from the command line.
  --reset-totp clears two-factor (set up again at next sign-in) and signs
  them out everywhere: for a lost authenticator.
  When two-factor isn't on, it prints a one-time setup code (24 hours): give
  it to them privately; their first staff sign-in needs it.`;
