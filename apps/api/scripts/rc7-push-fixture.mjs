import {randomUUID} from 'node:crypto';

// Loaded only in the disposable worker process. There is deliberately no network fallback.
if (process.env.NODE_ENV !== 'test' || process.env.TAMREEDY_RC7_PUSH_FIXTURE !== 'true') {
  throw new Error('An isolated RC7 worker is required');
}
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (options?.method !== 'POST') throw new Error('Unexpected fixture request method');
  if (url.href === 'https://oauth2.googleapis.com/token') {
    return Response.json({access_token:'rc7-test-provider-token',expires_in:3600});
  }
  if (url.href === 'https://fcm.googleapis.com/v1/projects/tamreedy-rc7-test/messages:send') {
    const {message} = JSON.parse(options.body);
    if (!message?.token?.startsWith('rc7-fixture-') ||
        options.headers.Authorization !== 'Bearer rc7-test-provider-token') {
      return Response.json({error:{status:'INVALID_ARGUMENT'}},{status:400});
    }
    return Response.json({name:'projects/tamreedy-rc7-test/messages/'+randomUUID()});
  }
  throw new Error('Outbound network access is disabled in the RC7 test worker');
};
