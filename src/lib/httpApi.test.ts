import assert from 'node:assert/strict';
import test from 'node:test';
import { handleSwitchboardRequest } from './httpApi.ts';

test('health reports the API is up', async () => {
  const response = await handleSwitchboardRequest(new Request('https://switchboard.test/api/health'));
  assert.equal(response?.status, 200);
  assert.deepEqual(await response?.json(), { ok: true });
});

test('pages are left to static assets', async () => {
  const response = await handleSwitchboardRequest(new Request('https://switchboard.test/'));
  assert.equal(response, null);
});

test('a private webhook is refused before any request is sent', async () => {
  const response = await handleSwitchboardRequest(new Request('https://switchboard.test/api/dispatch-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpointUrl: 'https://127.0.0.1/hook', isTest: true }),
  }));
  assert.equal(response?.status, 400);
  const body = await response?.json() as { error: string };
  assert.match(body.error, /Private network/);
});
