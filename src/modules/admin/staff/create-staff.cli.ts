import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createInterface } from 'node:readline';
import { CryptoModule } from '../../../common/crypto/crypto.module';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisModule } from '../../../redis/redis.module';
import { RedisService } from '../../../redis/redis.service';
import { SessionService } from '../../auth/session.service';
import {
  CREATE_STAFF_USAGE,
  createStaff,
  CreateStaffError,
  parseCreateStaffArgs,
  type CreateStaffArgs,
} from './create-staff';

/** `npm run admin:create -- --email … [--name …] [--role …] [--reset-totp]`. See create-staff.ts. */
@Module({ imports: [PrismaModule, RedisModule, CryptoModule] })
class CreateStaffCliModule {}

async function main(): Promise<number> {
  let args: CreateStaffArgs;
  try {
    args = parseCreateStaffArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${CREATE_STAFF_USAGE}`);
    return 2;
  }
  if (args.help || !args.email) {
    console.log(CREATE_STAFF_USAGE);
    return args.help ? 0 : 2;
  }

  const app = await NestFactory.createApplicationContext(CreateStaffCliModule, {
    logger: ['error', 'warn'],
  });
  try {
    const prisma = app.get(PrismaService);
    const exists = await prisma.user.findUnique({
      where: { email: args.email.trim().toLowerCase() },
      select: { id: true },
    });
    const password =
      !exists && args.name
        ? await readPassword('Password for the new account: ')
        : undefined;
    const result = await createStaff(
      {
        prisma,
        crypto: app.get(CryptoService),
        sessions: new SessionService(app.get(RedisService)),
      },
      { ...args, email: args.email, password },
    );
    console.log(
      `${result.created ? 'Created' : 'Updated'} ${args.email.trim().toLowerCase()} (${result.userId}): ` +
        `${result.previousRole ?? 'not staff'} → ${result.role}` +
        (result.totpReset
          ? ', two-factor reset and signed out everywhere'
          : '') +
        '.',
    );
    if (result.setupCode) {
      // Printed once, here only: it is stored hashed.
      console.log(
        `One-time setup code: ${result.setupCode} (works until ${result.setupCodeExpiresAt!.toISOString()}).\n` +
          'Give it to them privately. At their first staff sign-in they enter it with the ' +
          'first code from their authenticator app; without it two-factor can’t be set up. ' +
          'Run this again for a new code.',
      );
    } else {
      console.log('Two-factor is already on: no setup code needed.');
    }
    return 0;
  } catch (err) {
    if (err instanceof CreateStaffError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  } finally {
    await app.close();
  }
}

/** One line from stdin; hidden while typed at a terminal. Never echoed or logged. */
function readPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: process.stdin.isTTY,
    });
    if (process.stdin.isTTY) {
      process.stdout.write(prompt);
      // Swallow the echo of what's typed.
      (
        rl as unknown as { _writeToOutput: (s: string) => void }
      )._writeToOutput = () => undefined;
    }
    // Resolve before close(): it fires 'close' synchronously, which would
    // otherwise settle the promise with an empty password first.
    rl.once('line', (line) => {
      resolve(line);
      if (process.stdin.isTTY) process.stdout.write('\n');
      rl.close();
    });
    rl.once('close', () => resolve(''));
  });
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
    process.exit(1);
  },
);
