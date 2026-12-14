import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppException } from '../src/common/errors/app.exception';
import { CryptoModule } from '../src/common/crypto/crypto.module';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { DecryptionError } from '../src/common/crypto/aes-gcm';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

/** Per-user encryption against the real database (block 2.1). */
describe('CryptoService with Postgres', () => {
  let prisma: PrismaService;
  let crypto: CryptoService;
  const emails: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule, CryptoModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    crypto = moduleRef.get(CryptoService);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.$disconnect();
  });

  async function createUser(): Promise<string> {
    const email = `crypto-${randomUUID()}@example.test`;
    emails.push(email);
    const id = randomUUID();
    const { wrapped } = crypto.createUserKey(id);
    const user = await prisma.user.create({
      data: { id, email, name: 'Test', dekWrapped: wrapped },
    });
    return user.id;
  }

  it('encrypts a prayer point for its owner and reads it back', async () => {
    const userId = await createUser();
    const text = 'Ọlọ́run, give me wisdom for work 🙏🏾';
    const now = new Date();
    await prisma.prayerPoint.create({
      data: {
        id: randomUUID(),
        userId,
        textEnc: await crypto.encryptFor(userId, text, 'prayerPoint.text'),
        themes: [],
        createdAt: now,
        updatedAt: now,
      },
    });

    // A fresh read, not the cached key.
    crypto.forget(userId);
    const row = await prisma.prayerPoint.findFirstOrThrow({
      where: { userId },
    });
    expect(Buffer.from(row.textEnc).includes(Buffer.from('wisdom'))).toBe(
      false,
    );
    expect(row.textEnc[0]).toBe(1);
    expect(
      await crypto.decryptFor(userId, row.textEnc, 'prayerPoint.text'),
    ).toBe(text);
  });

  it("another user's key can't read it", async () => {
    const owner = await createUser();
    const other = await createUser();
    const blob = await crypto.encryptFor(owner, 'mine');
    await expect(crypto.decryptFor(other, blob)).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('once the user is deleted and forgotten, the key is gone', async () => {
    const userId = await createUser();
    await crypto.forUser(userId);
    await prisma.user.delete({ where: { id: userId } });
    crypto.forget(userId);
    await expect(crypto.forUser(userId)).rejects.toBeInstanceOf(AppException);
  });
});
