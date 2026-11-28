import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createService } from '../lib/server.mjs';
import { loadFixtureStore } from '../lib/store.mjs';

async function withServer(t) {
  const store = await loadFixtureStore();
  const server = createService(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { store, base: `http://127.0.0.1:${server.address().port}` };
}

const asRegulator = { 'x-actor-role': 'regulator' };
const asPlatform = { 'content-type': 'application/json', 'x-actor-role': 'platform' };
const asAgency = (sponsor) => ({ 'x-actor-role': 'agency', 'x-actor-sponsor': sponsor });

async function postJson(base, path, body, headers = asPlatform) {
  const res = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('权限：主管部门接口要角色，旅行社只能查自家', async (t) => {
  const { base } = await withServer(t);

  let res = await fetch(`${base}/audit/journeys/per-syn7`);
  assert.equal(res.status, 403);

  res = await fetch(`${base}/audit/journeys/per-syn7`, { headers: asAgency('agency-11') });
  assert.equal(res.status, 403);

  res = await fetch(`${base}/agency/agency-11/bookings`, { headers: asAgency('agency-12') });
  assert.equal(res.status, 403);

  res = await fetch(`${base}/no-such-route`, { headers: asRegulator });
  assert.equal(res.status, 404);
});

test('主管部门核查：行程归属、证据缺口、预算与调整清单', async (t) => {
  const { base } = await withServer(t);

  const res = await fetch(`${base}/audit/journeys/per-syn7`, { headers: asRegulator });
  assert.equal(res.status, 200);
  const { journeys } = await res.json();
  assert.equal(journeys.length, 2);

  const first = journeys[0];
  assert.equal(first.attributedBooking, 'BA1');
  assert.deepEqual(
    first.evidence.effective.map((visit) => visit.id),
    ['VI-1', 'VI-4', 'VI-7'],
  );
  assert.equal(first.award.status, '行程锁定');
  const ca1 = first.performance.find((perf) => perf.campaign === 'CA-1');
  assert.equal(ca1.qualified, false);
  assert.deepEqual(ca1.pendingProviders, ['旅宿']);

  const budgetRes = await fetch(`${base}/audit/budget/CA-1`, { headers: asRegulator });
  const budget = await budgetRes.json();
  assert.equal(budget.occupiedCents, 24000);
  assert.equal(budget.remainingCents, 366000);

  const adjRes = await fetch(`${base}/audit/adjustments`, { headers: asRegulator });
  const adj = await adjRes.json();
  const item = adj.adjustments.find((entry) => entry.settleRef === 'award-32');
  assert.equal(item.action, '需要追还');
  assert.deepEqual(adj.lockedJourneys, ['per-syn7@2026-12-05..2026-12-07']);

  const missing = await fetch(`${base}/audit/journeys/per-nobody`, { headers: asRegulator });
  assert.equal(missing.status, 404);
});

test('旅行社：只能看到自家报备与归属结果，看不到竞争方资料', async (t) => {
  const { base } = await withServer(t);

  const res = await fetch(`${base}/agency/agency-11/bookings`, { headers: asAgency('agency-11') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(
    body.bookings.map((booking) => booking.id),
    ['BA1'],
  );
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes('agency-12'), '不应泄露竞争方身份');
  assert.ok(!raw.includes('BA2') && !raw.includes('BA4'), '不应泄露竞争方报备编号');
  assert.equal(body.bookings[0].attributed, 'self');
  assert.equal(body.bookings[0].conflict, true);

  // 报备编号属于别家时按不存在处理。
  const other = await fetch(`${base}/agency/agency-11/bookings/BA2`, { headers: asAgency('agency-11') });
  assert.equal(other.status, 404);

  // agency-12 查自家 BA2：归属判给他家，可申辩。
  const lost = await fetch(`${base}/agency/agency-12/bookings/BA2`, { headers: asAgency('agency-12') });
  const lostBody = await lost.json();
  assert.equal(lostBody.attributed, 'other');
  assert.match(lostBody.remedy, /申辩/);

  // BA3 实绩未到：知道在等哪个提供方核验。
  const waiting = await fetch(`${base}/agency/agency-12/bookings/BA3`, { headers: asAgency('agency-12') });
  const waitingBody = await waiting.json();
  assert.deepEqual(waitingBody.performance.pendingProviders, ['旅宿', '活动方']);
  assert.match(waitingBody.remedy, /等待提供方核验/);
});

test('报备回执：带团前即可发现归属冲突与归属被挤掉的报备', async (t) => {
  const { base } = await withServer(t);

  await postJson(base, '/intake/consents', [
    { id: 'CX-A', travelerKey: 'per-x1', sponsor: 'agency-21', campaign: 'CA-2', agreedAt: '2027-01-02T09:00:00+08:00' },
    { id: 'CX-B', travelerKey: 'per-x1', sponsor: 'agency-22', campaign: 'CA-2', agreedAt: '2027-01-02T08:00:00+08:00' },
  ]);

  const first = await postJson(base, '/intake/bookings', {
    id: 'BB1',
    campaign: 'CA-2',
    travelerKey: 'per-x1',
    sponsor: 'agency-21',
    groupNo: 'G51',
    confirmedAt: '2027-01-02T10:00:00+08:00',
    startDay: '2027-01-10',
    endDay: '2027-01-12',
    consent: 'CX-A',
    originCity: '南区',
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.results[0].attributed, 'self');
  assert.equal(first.body.results[0].conflict, false);

  // 第二家报了同一人同一趟：受理更晚但同意更早，归属判给第二家，第一家被挤掉。
  const second = await postJson(base, '/intake/bookings', {
    id: 'BB2',
    campaign: 'CA-2',
    travelerKey: 'per-x1',
    sponsor: 'agency-22',
    groupNo: 'G52',
    confirmedAt: '2027-01-02T11:00:00+08:00',
    startDay: '2027-01-11',
    endDay: '2027-01-13',
    consent: 'CX-B',
    originCity: '南区',
  });
  assert.equal(second.body.results[0].attributed, 'self');
  assert.equal(second.body.results[0].conflict, true);
  assert.deepEqual(second.body.displaced, ['BB1']);
  // 两报备抵离相交，合并为同一趟。
  assert.equal(second.body.results[0].journey, 'per-x1@2027-01-10..2027-01-13');

  const view = await fetch(`${base}/agency/agency-21/bookings/BB1`, { headers: asAgency('agency-21') });
  assert.equal((await view.json()).attributed, 'other');
});

test('行程改动后财务查明调整对象：补登、更正、追还全流程', async (t) => {
  const { base } = await withServer(t);

  // 旅宿补登 12-06 跨夜：CA-1 恢复达标，award-32 无需追还（悬置核查可结案）。
  const added = await postJson(base, '/intake/visits', {
    id: 'VI-8',
    travelerKey: 'per-syn7',
    groupNo: 'G20',
    place: 'overnight',
    occurredAt: '2026-12-06T23:00:00+08:00',
    state: '核验',
  });
  assert.equal(added.status, 200);
  assert.equal(added.body.adjustments.some((item) => item.action === '需要追还'), false);

  let journeys = await (await fetch(`${base}/audit/journeys/per-syn7`, { headers: asRegulator })).json();
  assert.equal(journeys.journeys[0].award.status, '已拨款');

  // 旅宿更正撤销该夜晚：award-32 重新进入追还清单。
  const corrected = await postJson(base, '/intake/visits', {
    id: 'VI-9',
    travelerKey: 'per-syn7',
    groupNo: 'G20',
    place: 'overnight',
    occurredAt: '2026-12-06T23:00:00+08:00',
    state: '撤销',
    corrects: 'VI-8',
  });
  assert.equal(corrected.body.adjustments[0].settleRef, 'award-32');
  assert.equal(corrected.body.adjustments[0].action, '需要追还');

  // 财政确认追还前，额度不腾给同趟其他活动。
  const pending = await postJson(base, '/intake/refunds', {
    id: 'ST-9',
    settleRef: 'award-32',
    campaign: 'CA-1',
    groupNo: 'G20',
    confirmedCents: 24000,
    reasons: [],
    state: '待追还',
    travelerKey: 'per-syn7',
    booking: 'BA1',
  });
  assert.equal(pending.body.adjustments[0].action, '追还进行中');
  assert.equal(pending.body.budgets.find((budget) => budget.campaign === 'CA-1').occupiedCents, 24000);

  journeys = await (await fetch(`${base}/audit/journeys/per-syn7`, { headers: asRegulator })).json();
  assert.equal(journeys.journeys[0].award.status, '行程锁定');

  // 追还到账后：额度释放，同趟可核发最早有效同意的合格活动（CA-3）。
  const recovered = await postJson(base, '/intake/refunds', {
    id: 'ST-10',
    settleRef: 'award-32',
    campaign: 'CA-1',
    groupNo: 'G20',
    confirmedCents: 24000,
    reasons: [],
    state: '已追还',
    travelerKey: 'per-syn7',
    booking: 'BA1',
  });
  assert.equal(recovered.body.budgets.find((budget) => budget.campaign === 'CA-1').occupiedCents, 0);
  assert.deepEqual(recovered.body.adjustments, []);

  journeys = await (await fetch(`${base}/audit/journeys/per-syn7`, { headers: asRegulator })).json();
  assert.equal(journeys.journeys[0].award.status, '建议核发');
  assert.equal(journeys.journeys[0].award.booking, 'BA4');
  assert.equal(journeys.journeys[0].award.amountCents, 21000);
});

test('接入校验：缺字段、未知状态、重复编号与坏 JSON', async (t) => {
  const { base } = await withServer(t);

  let res = await postJson(base, '/intake/bookings', { id: 'BB9', campaign: 'CA-1' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /缺少字段/);

  res = await postJson(base, '/intake/visits', {
    id: 'VI-20',
    travelerKey: 'per-syn7',
    groupNo: 'G20',
    place: 'overnight',
    occurredAt: '2026-12-06T23:00:00+08:00',
    state: '撤销',
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /corrects/);

  res = await postJson(base, '/intake/visits', {
    id: 'VI-1',
    travelerKey: 'per-syn7',
    groupNo: 'G20',
    place: 'heritage',
    occurredAt: '2026-12-05T18:00:00+08:00',
    state: '核验',
  });
  assert.equal(res.status, 409);

  res = await postJson(base, '/intake/refunds', {
    id: 'ST-20',
    settleRef: 'award-99',
    campaign: 'CA-1',
    confirmedCents: 100,
    state: '莫名其妙',
    travelerKey: 'per-syn7',
    booking: 'BA1',
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /未知拨款状态/);

  const bad = await fetch(`${base}/intake/visits`, { method: 'POST', headers: asPlatform, body: 'not json' });
  assert.equal(bad.status, 400);
});
