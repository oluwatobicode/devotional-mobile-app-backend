// database errors that mean "busy, retry" and redaction of Prisma messages for logs

// Prisma codes for pool, connection and transaction-start trouble
const BUSY_PRISMA_CODES: ReadonlySet<string> = new Set([
  'P1001', // can't reach the database
  'P1002', // database timed out
  'P1008', // operation timed out
  'P1017', // server closed the connection
  'P2024', // timed out fetching a pool connection
  'P2037', // too many database connections
]);

// P2028 messages caused by load, not bugs (maxWait or the transaction timeout ran out)
const BUSY_TRANSACTION =
  /Unable to start a transaction in the given time|cannot be executed on an expired transaction/i;

// pg / Postgres errors that mean the database is out of connections or going away
const BUSY_DRIVER =
  /timeout exceeded when trying to connect|Connection terminated|ECONNREFUSED|ECONNRESET|too many clients|remaining connection slots|the database system is (?:starting up|shutting down|in recovery mode)|\b(?:53300|57P01|57P03|08000|08003|08006)\b/i;

// true when the error is retryable database pressure (answered 503 SERVER_BUSY)
export function isServerBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (BUSY_PRISMA_CODES.has(code)) return true;
    if (code === 'P2028') return BUSY_TRANSACTION.test(err.message);
  }
  if (err.name === 'PrismaClientInitializationError') return true;
  return BUSY_DRIVER.test(`${err.message} ${metaText(err)}`);
}

// Prisma error classes whose message can quote query arguments
export function isPrismaError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    (/^PrismaClient\w*Error$/.test(err.name) ||
      err.name === 'DriverAdapterError')
  );
}

// the error without its message (arguments, emails); keeps name, code and stack frames
export function redactPrismaError(err: Error): Error {
  const code = (err as { code?: unknown }).code;
  const summary = `${err.name}${typeof code === 'string' ? ` ${code}` : ''} (message redacted)`;
  const redacted = new Error(summary);
  redacted.name = err.name;
  const frames = (err.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line));
  redacted.stack = [`${err.name}: ${summary}`, ...frames].join('\n');
  return redacted;
}

function metaText(err: Error): string {
  const meta = (err as { meta?: unknown }).meta;
  if (!meta) return '';
  try {
    return JSON.stringify(meta);
  } catch {
    return '';
  }
}
