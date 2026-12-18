import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PrismaModule } from '../../../../../prisma/prisma.module';
import { PrismaService } from '../../../../../prisma/prisma.service';
import {
  formatVerseImportReport,
  importVerses,
  MAX_IMPORT_BYTES,
  parseVerseImportArgs,
  VERSE_IMPORT_USAGE,
  VerseImportError,
  verseImportSummaryLine,
  type VerseImportArgs,
} from './verse-import';

// npm run verses:import -- --file <csv> [--dry-run] [--allow-partial]
@Module({ imports: [PrismaModule] })
class VerseImportCliModule {}

async function main(): Promise<number> {
  let args: VerseImportArgs;
  try {
    args = parseVerseImportArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${VERSE_IMPORT_USAGE}`);
    return 2;
  }
  if (args.help || !args.file) {
    console.log(VERSE_IMPORT_USAGE);
    return args.help ? 0 : 2;
  }

  // npm runs scripts from the package root; paths are from where it was typed
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), args.file);
  let input: string;
  try {
    const info = await stat(path);
    // a device or pipe reports size 0 and could be read forever
    if (!info.isFile()) {
      console.error(`${path} isn't a regular file.`);
      return 1;
    }
    if (info.size > MAX_IMPORT_BYTES) {
      console.error(`${path} is over ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`);
      return 1;
    }
    input = await readFile(path, 'utf8');
  } catch (err) {
    console.error(`Can't read ${path}: ${(err as Error).message}`);
    return 1;
  }

  const app = await NestFactory.createApplicationContext(VerseImportCliModule, {
    logger: ['error', 'warn'],
  });
  try {
    const report = await importVerses(app.get(PrismaService), input, {
      dryRun: args.dryRun,
      allowPartial: args.allowPartial,
    });
    console.log(formatVerseImportReport(report));
    console.log(verseImportSummaryLine(args.file, report));
    return report.invalid.length && !report.written ? 1 : 0;
  } catch (err) {
    if (err instanceof VerseImportError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  } finally {
    await app.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
    process.exit(1);
  },
);
