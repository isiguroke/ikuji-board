import test from 'node:test';
import assert from 'node:assert/strict';
import { boardRevision, forgetHistory, tasksConfig, onRequestGet } from '../functions/api/data.js';

test('TV revision checks require Access', async () => {
  const response = await onRequestGet({ request: new Request('https://example.org/api/data?revision=1'), env: {ACCESS_TEAM_DOMAIN:'example.cloudflareaccess.com',ACCESS_AUD:'test'} });
  assert.equal(response.status, 401);
});

test('revision follows successful writes and checks a different edge after expiry', async t => {
  const env = { TASKS_GITHUB_REPO:'example/board', TASKS_GITHUB_TOKEN:'dummy' };
  const cfg = tasksConfig(env);
  let time = Date.now();
  t.mock.method(Date,'now',()=>time);
  const fetch = t.mock.method(globalThis,'fetch', async () => Response.json([{sha:'remote'}]));
  await forgetHistory(cfg,'local');
  assert.equal(await boardRevision(env),'local');
  assert.equal(fetch.mock.callCount(),0);
  time += 13000;
  assert.equal(await boardRevision(env),'remote');
  assert.equal(fetch.mock.callCount(),1);
  await forgetHistory(cfg,'next');
  assert.equal(await boardRevision(env),'next');
});
