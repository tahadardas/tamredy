/** Structured worker failures. Only fixed vocabulary leaves this module: no messages, parameters or data. */
const categories: [string, RegExp][] = [
  ['DATABASE_POOL_TIMEOUT', /timeout exceeded when trying to connect|Connection terminated due to connection timeout/i],
  ['DATABASE_CONNECTION_LOST', /Connection terminated|not queryable/i],
  ['REDIS_NOT_READY', /Stream isn't writeable|Connection is closed/i],
  ['REDIS_COMMAND_TIMEOUT', /Command timed out/i],
  ['REDIS_RETRY_LIMIT', /max retries per request/i],
];
const safeCode = /^[A-Z0-9_]{1,60}$/;

export function describeFailure(job: string, error: unknown) {
  const err = error instanceof Error ? error : null;
  const candidate = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  const category = err ? categories.find(([, pattern]) => pattern.test(err.message))?.[0] : undefined;
  const code = typeof candidate === 'string' && safeCode.test(candidate) ? candidate : 'WORKER_OPERATION_FAILED';
  const name = err?.name ?? 'UnknownError';
  return {
    service: 'tamreedy-worker', event: 'job.failed', job, code,
    errorType: /^[A-Za-z0-9_]{1,60}$/.test(name) ? name : 'UnknownError',
    ...(/^[0-9A-Z]{5}$/.test(code) && /\d/.test(code) ? { sqlState: code } : {}),
    ...(category ? { category } : {}),
  };
}

export function logFailure(job: string, error: unknown) {
  console.error(JSON.stringify(describeFailure(job, error)));
}
