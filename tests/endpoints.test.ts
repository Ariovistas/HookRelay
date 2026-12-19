// Endpoint lifecycle over the API: versions and If-Match, pause/resume/disable, signing key
// rotation, subscriptions, quotas, settings, audit paging. All receivers are local.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';

let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup({ timeoutMs: 400, leaseMs: 5_000 });
});
afterEach(async () => {
  await ctx.close();
});

const url = (route: string) => `${ctx.receiver.url}/hooks/${route}`;
async function drain(max = 40) {
  for (let i = 0; i < max; i++) {
    await ctx.rt.worker.tick();
    const n = await ctx.rt.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries d JOIN endpoints e USING (tenant_id, endpoint_id) WHERE d.status IN ('PENDING','LEASED','RETRY_WAIT') AND e.status = 'ACTIVE'`);
    if (n[0]!.n === 0) return;
    ctx.clock.advance(60_000);
  }
}

test('GET returns the version as an ETag; PATCH without If-Match is 428, a stale one 412', async () => {
  const ep = await endpointFor(ctx, 'v', 'v.test');
  const g = await fetch(`${ctx.api}/api/v1/endpoints/${ep.id}`, { headers: { authorization: `Bearer ${ctx.key}` } });
  assert.equal(g.headers.get('etag'), '"1"');
  const none = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'renamed' });
  assert.equal(none.status, 428);
  assert.equal(none.body.error.code, 'precondition_required');
  const ok = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'renamed', description: 'Order sync' }, { 'if-match': '"1"' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.endpoint.version, 2);
  assert.equal(ok.body.endpoint.name, 'renamed');
  const stale = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'again' }, { 'if-match': '"1"' });
  assert.equal(stale.status, 412);
  assert.equal(stale.body.error.code, 'version_mismatch');
  assert.equal((await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'again' }, { 'if-match': '2' })).status, 200);
});

test('version history records every edit and status change', async () => {
  const ep = await endpointFor(ctx, 'h', 'h.test');
  assert.equal((await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'h2' }, { 'if-match': '1' })).status, 200);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'maintenance window' });
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/resume`, { reason: 'maintenance done' });
  const v = await ctx.call('GET', `/api/v1/endpoints/${ep.id}/versions`);
  const changes = v.body.data.map((x: any) => x.change);
  for (const c of ['edited', 'pause', 'resume']) assert.ok(changes.includes(c), `${c} in ${changes}`);
});

test('changing the URL is checked against the allow-list', async () => {
  const ep = await endpointFor(ctx, 'u', 'u.test');
  const r = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { url: 'https://elsewhere.example/hook' }, { 'if-match': '1' });
  assert.equal(r.status, 422);
  assert.equal(r.body.error.code, 'destination_not_allowed');
});

test('editing with pending=keep leaves queued deliveries on the old version; pending=cancel cancels them', async () => {
  const ep = await endpointFor(ctx, 'q', 'q.test');
  const paused = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'hold the queue' });
  const v = paused.body.endpoint.version; // status changes are versions too
  assert.equal(v, 2);
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'q.test', { i }, `q-${i}`);
  const keep = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { url: url('q2') }, { 'if-match': String(v) });
  assert.equal(keep.body.cancelled, 0);
  assert.equal(keep.body.queued_on_previous_version, 3);
  const cancel = await ctx.call('PATCH', `/api/v1/endpoints/${ep.id}`, { name: 'q-final', pending: 'cancel' }, { 'if-match': String(v + 1) });
  assert.equal(cancel.body.cancelled, 3);
  const ds = await ctx.call('GET', `/api/v1/deliveries?endpoint_id=${ep.id}`);
  assert.ok(ds.body.data.every((d: any) => d.status === 'CANCELLED' && d.endpoint_version === v && d.target_url.endsWith('/hooks/q')));
});

test('pause keeps the queue and sends nothing; resume drains it', async () => {
  const ep = await endpointFor(ctx, 'p', 'p.test');
  const paused = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'receiver deploy' });
  assert.equal(paused.body.endpoint.status, 'PAUSED');
  for (let i = 0; i < 4; i++) await sendEvent(ctx, 'p.test', { i }, `p-${i}`);
  for (let i = 0; i < 3; i++) await ctx.rt.worker.tick();
  assert.equal(ctx.receiver.sideEffectsFor('p').length, 0);
  const again = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'twice is fine' });
  assert.equal(again.body.changed, false);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/resume`, { reason: 'deploy finished' });
  await drain();
  assert.equal(ctx.receiver.sideEffectsFor('p').length, 4);
});

test('disable cancels waiting work; enable brings the endpoint back for new events only', async () => {
  const ep = await endpointFor(ctx, 'd', 'd.test');
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'stop sends' });
  await sendEvent(ctx, 'd.test', {}, 'd-1');
  const dis = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/disable`, { reason: 'customer churned' });
  assert.equal(dis.body.cancelled, 1);
  assert.equal(dis.body.endpoint.status, 'DISABLED');
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/resume`, { reason: 'try it' })).status, 409);
  const en = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/enable`, { reason: 'customer returned' });
  assert.equal(en.body.status, 'ACTIVE');
  await sendEvent(ctx, 'd.test', {}, 'd-2');
  await drain();
  assert.equal(ctx.receiver.sideEffectsFor('d').length, 1);
});

test('a reason of at least 3 characters is required for state changes', async () => {
  const ep = await endpointFor(ctx, 'r', 'r.test');
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'x' })).status, 400);
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, {})).status, 400);
});

test('key rotation: stage, both keys accepted by the receiver, activate, old key retired', async () => {
  const ep = await endpointFor(ctx, 'k', 'k.test');
  const staged = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys`);
  assert.equal(staged.status, 201);
  assert.equal(staged.body.status, 'STAGED');
  assert.match(staged.body.signing_secret, /^whsec_/);
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys`)).status, 409);
  // until activation the old key still signs
  await sendEvent(ctx, 'k.test', { n: 1 }, 'k-1');
  await drain();
  ctx.receiver.addKey('k', staged.body.key_id, staged.body.signing_secret);
  const act = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys/${staged.body.key_id}/activate`);
  assert.equal(act.status, 200);
  const keys = (await ctx.call('GET', `/api/v1/endpoints/${ep.id}/keys`)).body.data;
  assert.deepEqual(keys.map((k: any) => k.status).sort(), ['ACTIVE', 'RETIRED']);
  assert.ok(keys.every((k: any) => k.signing_secret === undefined && k.secret_ciphertext === undefined));
  await sendEvent(ctx, 'k.test', { n: 2 }, 'k-2');
  await drain();
  ctx.receiver.removeKey('k', ep.key_id);
  await sendEvent(ctx, 'k.test', { n: 3 }, 'k-3');
  await drain();
  assert.equal(ctx.receiver.sideEffectsFor('k').length, 3);
  assert.equal(ctx.receiver.stats.k!.rejected, 0);
  const at = await ctx.rt.db.query<{ key_id: string }>(`SELECT a.key_id FROM attempts a JOIN deliveries d USING (delivery_id) WHERE d.endpoint_id = $1 ORDER BY a.started_at`, [ep.id]);
  assert.deepEqual(at.map((r) => r.key_id), [ep.key_id, staged.body.key_id, staged.body.key_id]);
});

test('only a staged key can be activated; unknown keys are 404', async () => {
  const ep = await endpointFor(ctx, 'k2', 'k2.test');
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys/${ep.key_id}/activate`)).status, 409);
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys/key_nope/activate`)).status, 404);
});

test('revoking the active key pauses the endpoint so nothing goes out unsigned', async () => {
  const ep = await endpointFor(ctx, 'rv', 'rv.test');
  const r = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys/${ep.key_id}/revoke`, { reason: 'key leaked in a log' });
  assert.equal(r.status, 200);
  assert.equal(r.body.endpoint_paused, true);
  assert.equal((await ctx.call('GET', `/api/v1/endpoints/${ep.id}`)).body.status, 'PAUSED');
  const staged = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys`);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/keys/${staged.body.key_id}/activate`);
  ctx.receiver.addKey('rv', staged.body.key_id, staged.body.signing_secret);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/resume`, { reason: 'new key in place' });
  await sendEvent(ctx, 'rv.test', {}, 'rv-1');
  await drain();
  assert.equal(ctx.receiver.sideEffectsFor('rv').length, 1);
  const audit = await ctx.call('GET', '/api/v1/audit?action=key.revoke');
  assert.equal(audit.body.data[0].reason, 'key leaked in a log');
});

test('subscriptions: list by endpoint, delete, and event types', async () => {
  const ep = await endpointFor(ctx, 's', 's.one');
  const two = await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: ep.id, event_type: 's.two' });
  assert.equal(two.status, 201);
  const list = await ctx.call('GET', `/api/v1/subscriptions?endpoint_id=${ep.id}`);
  assert.equal(list.body.data.length, 2);
  assert.equal((await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: ep.id, event_type: 'bad type!' })).status, 400);
  const del = await ctx.call('DELETE', `/api/v1/subscriptions/${two.body.id}`);
  assert.equal(del.status, 200);
  assert.equal((await ctx.call('GET', `/api/v1/subscriptions?endpoint_id=${ep.id}`)).body.data.length, 1);
  await sendEvent(ctx, 'other.kind', {}, 'o-1');
  const types = (await ctx.call('GET', '/api/v1/event-types')).body.data;
  assert.ok(types.includes('s.one') && types.includes('other.kind'));
});

test('an event with no subscribers is accepted with zero deliveries', async () => {
  const r = await sendEvent(ctx, 'nobody.listens', { a: 1 }, 'n-1');
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.deliveries, []);
});

test('per-tenant rate limit: 429 rate_limited, resets next minute, other tenants unaffected', async () => {
  await ctx.call('PATCH', '/api/v1/settings', { events_per_minute: 3 });
  const codes: number[] = [];
  for (let i = 0; i < 5; i++) codes.push((await sendEvent(ctx, 'rl.test', { i }, `rl-${i}`)).status);
  assert.deepEqual(codes, [202, 202, 202, 429, 429]);
  const other = await ctx.rt.store.bootstrap('Other tenant');
  assert.equal((await ctx.call('POST', '/api/v1/events', { type: 'rl.test', data: {} }, { 'idempotency-key': 'o-1' }, other.token)).status, 202);
  ctx.clock.advance(61_000);
  assert.equal((await sendEvent(ctx, 'rl.test', {}, 'rl-next')).status, 202);
  const m = await (await fetch(`${ctx.api}/metrics`)).text();
  assert.match(m, /hookrelay_events_rejected_total\{reason="rate_limited"\} 2/);
});

test('an idempotent repeat does not use quota', async () => {
  await ctx.call('PATCH', '/api/v1/settings', { events_per_minute: 1 });
  assert.equal((await sendEvent(ctx, 'iq.test', {}, 'iq-1')).status, 202);
  assert.equal((await sendEvent(ctx, 'iq.test', {}, 'iq-1')).status, 200);
});

test('backlog cap: 429 backlog_full when too many deliveries are waiting', async () => {
  const ep = await endpointFor(ctx, 'b', 'b.test');
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'let it pile up' });
  await ctx.call('PATCH', '/api/v1/settings', { backlog_cap: 10 });
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await sendEvent(ctx, 'b.test', {}, `b-${i}`)).status;
  assert.equal(last, 429);
  const r = await sendEvent(ctx, 'b.test', {}, 'b-x');
  assert.equal(r.body.error.code, 'backlog_full');
});

test('settings are validated and audited', async () => {
  assert.equal((await ctx.call('PATCH', '/api/v1/settings', { events_per_minute: 0 })).status, 400);
  assert.equal((await ctx.call('PATCH', '/api/v1/settings', { unknown: 1 })).status, 400);
  const ok = await ctx.call('PATCH', '/api/v1/settings', { payload_retention_days: 3, name: 'Renamed tenant' });
  assert.equal(ok.status, 200);
  const s = (await ctx.call('GET', '/api/v1/settings')).body;
  assert.equal(s.payload_retention_days, 3);
  assert.equal(s.name, 'Renamed tenant');
  assert.equal(s.limits.max_attempts, ctx.config.retry.maxAttempts);
  assert.equal((await ctx.call('GET', '/api/v1/audit?action=tenant.settings')).body.data.length, 1);
});

test('the audit log pages with a stable cursor and filters by target', async () => {
  const ep = await endpointFor(ctx, 'a', 'a.test');
  for (let i = 0; i < 6; i++) await ctx.call('POST', `/api/v1/endpoints/${ep.id}/${i % 2 ? 'resume' : 'pause'}`, { reason: `toggle ${i}` });
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const p: any = await ctx.call('GET', `/api/v1/audit?target=${ep.id}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...p.body.data.map((a: any) => a.audit_id));
    cursor = p.body.next_cursor;
  } while (cursor);
  assert.equal(seen.length, 7); // create + 6 toggles
  assert.equal(new Set(seen).size, 7);
});

test('event payloads are visible to admins only, on request', async () => {
  await endpointFor(ctx, 'pl', 'pl.test');
  const ev = await sendEvent(ctx, 'pl.test', { card_last4: '4242' }, 'pl-1');
  const plain = await ctx.call('GET', `/api/v1/events/${ev.body.id}`);
  assert.equal(plain.body.payload, undefined);
  const full = await ctx.call('GET', `/api/v1/events/${ev.body.id}?include=payload`);
  assert.equal(JSON.parse(full.body.payload).data.card_last4, '4242');
  const reader = await ctx.call('POST', '/api/v1/keys', { label: 'reader', scopes: ['events:read'] });
  assert.equal((await ctx.call('GET', `/api/v1/events/${ev.body.id}?include=payload`, undefined, {}, reader.body.token)).status, 403);
});

test('API keys: list shows only a prefix, revoke takes effect at once, expiry is enforced', async () => {
  const k = await ctx.call('POST', '/api/v1/keys', { label: 'short-lived', scopes: ['events:read'], expires_in_days: 1 });
  assert.equal(k.status, 201);
  const list = (await ctx.call('GET', '/api/v1/keys')).body.data;
  const row = list.find((x: any) => x.id === k.body.id);
  assert.ok(row.prefix.endsWith('…') && !row.prefix.includes(k.body.token.slice(8)));
  assert.equal((await ctx.call('GET', '/api/v1/endpoints', undefined, {}, k.body.token)).status, 200);
  ctx.clock.advance(25 * 3_600_000);
  assert.equal((await ctx.call('GET', '/api/v1/endpoints', undefined, {}, k.body.token)).status, 401);
  const k2 = await ctx.call('POST', '/api/v1/keys', { label: 'revoke-me', scopes: ['events:read'] });
  assert.equal((await ctx.call('DELETE', `/api/v1/keys/${k2.body.id}`)).status, 200);
  assert.equal((await ctx.call('GET', '/api/v1/endpoints', undefined, {}, k2.body.token)).status, 401);
  assert.equal((await ctx.call('DELETE', `/api/v1/keys/${k2.body.id}`)).status, 404);
});

test('endpoint health summarises the last day per endpoint', async () => {
  const good = await endpointFor(ctx, 'hg', 'hg.test');
  const bad = await endpointFor(ctx, 'hb', 'hg.test', { kind: 'status', status: 410 });
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'hg.test', { i }, `hg-${i}`);
  await drain();
  const h = (await ctx.call('GET', '/api/v1/endpoints/health')).body.data;
  assert.deepEqual(h[good.id].by_status, { SUCCEEDED: 3 });
  assert.equal(h[good.id].success_rate_24h, 1);
  assert.equal(h[good.id].attempts_24h, 3);
  assert.deepEqual(h[bad.id].by_status, { FAILED: 3 });
  assert.equal(h[bad.id].success_rate_24h, 0);
  assert.equal(typeof h[good.id].p95_ms_24h, 'number');
});
