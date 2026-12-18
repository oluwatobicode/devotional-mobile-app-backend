import { Test, type TestingModule } from '@nestjs/testing';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { VerseStatus } from '../src/generated/prisma/enums';
import {
  importVerses,
  VerseImportError,
} from '../src/modules/admin/content/verses/import/verse-import';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

// Block 6.2: verse CSV import against the test database

jest.setTimeout(60_000);

const IDS = ['NAM.1.7', 'HAB.3.17-18', 'ZEP.3.17', 'HAG.2.4', 'MAL.3.6'];
const HEADER = 'ref,text,thought,themes,seasons';
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n');

const FIRST = csv(
  'Nahum 1:7,"The LORD is good, a strong hold in the day of trouble; and he knoweth them that trust in him.",,protection|faith,',
  'Habakkuk 3:17-18,"Although the fig tree shall not blossom...\nYet I will rejoice in the LORD, I will joy in the God of my salvation.",A thought,joy;praise,',
  'ZEP.3.17,"The LORD thy God in the midst of thee is mighty; he will save, he will rejoice over thee with joy.",,love|joy,advent',
);

describe('Verse import (e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;

  const clean = () => prisma.verse.deleteMany({ where: { id: { in: IDS } } });
  const rows = () =>
    prisma.verse.findMany({
      where: { id: { in: IDS } },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [PrismaModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    await clean();
  });

  afterAll(async () => {
    await clean();
    await moduleRef.close();
  });

  it('a dry run reports the plan and writes nothing', async () => {
    const report = await importVerses(prisma, FIRST, { dryRun: true });
    expect(report).toMatchObject({
      dryRun: true,
      written: false,
      rows: 3,
      created: ['NAM.1.7', 'HAB.3.17-18', 'ZEP.3.17'],
      updated: [],
      skipped: [],
      invalid: [],
    });
    expect(await rows()).toEqual([]);
  });

  it('the first import creates DRAFT verses', async () => {
    const report = await importVerses(prisma, FIRST);
    expect(report.written).toBe(true);
    expect(report.created).toHaveLength(3);
    const saved = await rows();
    expect(saved.map((v) => [v.id, v.status])).toEqual([
      ['HAB.3.17-18', VerseStatus.DRAFT],
      ['NAM.1.7', VerseStatus.DRAFT],
      ['ZEP.3.17', VerseStatus.DRAFT],
    ]);
    expect(saved[0]).toMatchObject({
      book: 'HAB',
      chapter: 3,
      verse: 17,
      verseEnd: 18,
      thought: 'A thought',
      themes: ['joy', 'praise'],
      seasons: [],
      reviewedBy: null,
      reviewedAt: null,
    });
    expect(saved[0].text).toContain('\nYet I will rejoice');
    expect(saved[2].seasons).toEqual(['advent']);
  });

  it('running the same file again changes nothing', async () => {
    const before = await rows();
    const report = await importVerses(prisma, FIRST);
    expect(report).toMatchObject({
      created: [],
      updated: [],
      unchanged: ['NAM.1.7', 'HAB.3.17-18', 'ZEP.3.17'],
      skipped: [],
    });
    expect(await rows()).toEqual(before);
  });

  it('a re-import updates drafts and skips reviewed verses, never overwriting them', async () => {
    const reviewedAt = new Date('2026-12-01T10:00:00Z');
    await prisma.verse.update({
      where: { id: 'NAM.1.7' },
      data: {
        status: VerseStatus.APPROVED,
        thought: 'Pastor approved',
        reviewedBy: 'Pastor Ade',
        reviewedAt,
      },
    });
    await prisma.verse.update({
      where: { id: 'ZEP.3.17' },
      data: { status: VerseStatus.RETIRED },
    });
    const approvedBefore = await prisma.verse.findUnique({
      where: { id: 'NAM.1.7' },
    });

    const report = await importVerses(
      prisma,
      csv(
        'Nah 1:7,Overwritten text,New thought,hope,',
        'Hab 3:17-18,New draft text,New thought,joy|strength,',
        'Zephaniah 3:17,Changed,,love,',
        'Haggai 2:4,"Yet now be strong, O Zerubbabel, saith the LORD.",,courage|strength,',
      ),
    );
    expect(report.written).toBe(true);
    expect(report.created).toEqual(['HAG.2.4']);
    expect(report.updated).toEqual(['HAB.3.17-18']);
    expect(report.skipped).toEqual([
      { id: 'NAM.1.7', line: 2, status: VerseStatus.APPROVED },
      { id: 'ZEP.3.17', line: 4, status: VerseStatus.RETIRED },
    ]);

    expect(await prisma.verse.findUnique({ where: { id: 'NAM.1.7' } })).toEqual(
      approvedBefore,
    );
    const zep = await prisma.verse.findUnique({ where: { id: 'ZEP.3.17' } });
    expect(zep?.text).not.toBe('Changed');
    const hab = await prisma.verse.findUnique({ where: { id: 'HAB.3.17-18' } });
    expect(hab).toMatchObject({
      status: VerseStatus.DRAFT,
      text: 'New draft text',
      thought: 'New thought',
      themes: ['joy', 'strength'],
    });
    const hag = await prisma.verse.findUnique({ where: { id: 'HAG.2.4' } });
    expect(hag?.status).toBe(VerseStatus.DRAFT);
  });

  it('invalid rows are reported and block the whole write', async () => {
    const report = await importVerses(
      prisma,
      csv(
        'Malachi 3:6,"For I am the LORD, I change not.",,hope,',
        'Hab 3:17-18,Should not land,,joy,',
        'Jo 3:16,text,,,',
        'Malachi 3:6,again,,,',
        'Malachi 9:1,text,,,',
        'Haggai 2:5,,,,',
      ),
    );
    expect(report.written).toBe(false);
    expect(report.created).toEqual(['MAL.3.6']);
    expect(report.updated).toEqual(['HAB.3.17-18']);
    expect(report.invalid.map((r) => r.line)).toEqual([4, 5, 6, 7]);
    expect(report.invalid[1].reasons).toEqual([
      'Same verse (MAL.3.6) as line 2.',
    ]);
    expect(report.invalid[2].reasons).toEqual(['Malachi has 4 chapters.']);
    expect(
      await prisma.verse.findUnique({ where: { id: 'MAL.3.6' } }),
    ).toBeNull();
    const hab = await prisma.verse.findUnique({ where: { id: 'HAB.3.17-18' } });
    expect(hab?.text).toBe('New draft text');
  });

  it('--allow-partial writes the valid rows and still reports the rest', async () => {
    const report = await importVerses(
      prisma,
      csv(
        'Malachi 3:6,"For I am the LORD, I change not.",,hope,',
        'Jo 3:16,text,,,',
      ),
      { allowPartial: true },
    );
    expect(report.written).toBe(true);
    expect(report.created).toEqual(['MAL.3.6']);
    expect(report.invalid).toHaveLength(1);
    const mal = await prisma.verse.findUnique({ where: { id: 'MAL.3.6' } });
    expect(mal?.status).toBe(VerseStatus.DRAFT);
  });

  it('a verse added between the plan and the write: a clear error, nothing written', async () => {
    await prisma.verse.delete({ where: { id: 'HAG.2.4' } });
    const before = await prisma.verse.findUniqueOrThrow({
      where: { id: 'HAB.3.17-18' },
    });
    // the panel adds HAG.2.4 just before the import's createMany
    const racing = {
      verse: prisma.verse,
      $transaction: (
        fn: (tx: Pick<PrismaService, 'verse'>) => Promise<void>,
        opts: { timeout: number; maxWait: number },
      ) =>
        prisma.$transaction(
          (tx) =>
            fn({
              verse: {
                findMany: (args: never) => tx.verse.findMany(args),
                updateMany: (args: never) => tx.verse.updateMany(args),
                createMany: async (
                  args: Parameters<typeof tx.verse.createMany>[0],
                ) => {
                  await prisma.verse.create({
                    data: {
                      id: 'HAG.2.4',
                      book: 'HAG',
                      chapter: 2,
                      verse: 4,
                      text: 'Added in the panel.',
                      thought: '',
                    },
                  });
                  return tx.verse.createMany(args);
                },
              },
            } as unknown as Pick<PrismaService, 'verse'>),
          opts,
        ),
    } as unknown as PrismaService;

    const run = importVerses(
      racing,
      csv(
        'Haggai 2:4,"Be strong, all ye people of the land.",,courage,',
        'Habakkuk 3:17-18,Changed text,,joy,',
      ),
    );
    await expect(run).rejects.toThrow(VerseImportError);
    await expect(run).rejects.toThrow(
      'Verse HAG.2.4 was added while importing; nothing was written. Run the import again.',
    );
    const hag = await prisma.verse.findUniqueOrThrow({
      where: { id: 'HAG.2.4' },
    });
    expect(hag.text).toBe('Added in the panel.');
    expect(
      await prisma.verse.findUniqueOrThrow({ where: { id: 'HAB.3.17-18' } }),
    ).toEqual(before);
  });

  it('a file that cannot be read at all writes nothing', async () => {
    await expect(
      importVerses(prisma, 'ref,body\nMalachi 3:6,x'),
    ).rejects.toThrow(VerseImportError);
    await expect(
      importVerses(prisma, `${HEADER}\n"Malachi 3:6,unclosed`),
    ).rejects.toThrow(/never closed/);
  });

  describe('the CLI', () => {
    const run = promisify(execFile);
    const root = resolve(__dirname, '..');
    const cli = 'src/modules/admin/content/verses/import/verse-import.cli.ts';
    let dir: string;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'verse-import-'));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const exec = async (file: string, ...flags: string[]) => {
      try {
        const { stdout } = await run(
          join(root, 'node_modules/.bin/tsx'),
          [cli, '--file', file, ...flags],
          { cwd: root, env: { ...process.env, INIT_CWD: dir } },
        );
        return { code: 0, stdout };
      } catch (err) {
        const e = err as { code: number; stdout: string; stderr: string };
        return { code: e.code, stdout: e.stdout + e.stderr };
      }
    };

    it('dry-runs a file relative to where it was typed, then reports invalid rows with exit 1', async () => {
      writeFileSync(
        join(dir, 'ok.csv'),
        csv('Malachi 3:6,"For I am the LORD, I change not.",,hope|faith,'),
      );
      const ok = await exec('ok.csv', '--dry-run');
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain('Updated (would be): 1');
      expect(ok.stdout).toContain('Dry run: nothing was written.');
      expect(ok.stdout).toMatch(
        /verses:import file=ok\.csv rows=1 created=0 updated=1 .* dryRun=true written=false/,
      );
      const mal = await prisma.verse.findUnique({ where: { id: 'MAL.3.6' } });
      expect(mal?.themes).toEqual(['hope']);

      writeFileSync(join(dir, 'bad.csv'), csv('Jo 3:16,text,,,'));
      const bad = await exec('bad.csv');
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain('line 2 (Jo 3:16):');
      expect(bad.stdout).toContain('Nothing was written');

      const missing = await exec('nope.csv');
      expect(missing.code).toBe(1);
      expect(missing.stdout).toContain("Can't read");
    });

    it('refuses a directory or a device instead of reading it', async () => {
      const folder = await exec('.');
      expect(folder.code).toBe(1);
      expect(folder.stdout).toContain("isn't a regular file");
      const device = await exec('/dev/zero');
      expect(device.code).toBe(1);
      expect(device.stdout).toContain("isn't a regular file");
    });
  });
});
