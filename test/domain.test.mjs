import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOfTime, instantOf, parseDay } from '../lib/days.mjs';
import { analyze, budgetView, collectEvidence, groupJourneys } from '../lib/domain.mjs';
import { addRecord, createStore, loadFixtureStore } from '../lib/store.mjs';

const CAMPAIGNS = [
  { id: 'CA-1', originCity: '北区', overnights: 2, checkpoints: ['heritage', 'ridge'], rateCents: 24000, maxCents: 390000 },
  { id: 'CA-2', originCity: '南区', overnights: 1, checkpoints: ['heritage', 'city'], rateCents: 17000, maxCents: 240000 },
  { id: 'CA-3', originCity: '北区', overnights: 1, checkpoints: ['heritage', 'ridge'], rateCents: 21000, maxCents: 45000 },
];

function booking(over = {}) {
  return {
    id: 'B1',
    campaign: 'CA-1',
    travelerKey: 't1',
    sponsor: 's1',
    groupNo: 'G1',
    confirmedAt: '2026-12-01T09:00:00+08:00',
    startDay: '2026-12-05',
    endDay: '2026-12-07',
    consent: 'C1',
    originCity: '北区',
    ...over,
  };
}

function consent(over = {}) {
  return { id: 'C1', travelerKey: 't1', sponsor: 's1', campaign: 'CA-1', agreedAt: '2026-12-01T08:00:00+08:00', ...over };
}

function visit(over = {}) {
  return { id: 'V1', travelerKey: 't1', groupNo: 'G1', place: 'heritage', occurredAt: '2026-12-05T18:00:00+08:00', state: '核验', ...over };
}

function refund(over = {}) {
  return {
    id: 'R1',
    settleRef: 'award-1',
    campaign: 'CA-1',
    groupNo: 'G1',
    confirmedCents: 24000,
    reasons: [],
    state: '已拨',
    travelerKey: 't1',
    booking: 'B1',
    ...over,
  };
}

function storeWith(seed) {
  return createStore({ campaigns: CAMPAIGNS, ...seed });
}

function planOf(result, travelerKey, startDay) {
  return result.plans.find((plan) => plan.journey.travelerKey === travelerKey && plan.journey.startDay === startDay);
}

test('日历日解析与时刻落款日期', () => {
  assert.equal(dayOfTime('2026-12-05T18:00+08:00'), '2026-12-05');
  assert.equal(dayOfTime('2026-12-05T23:30:00Z'), '2026-12-05');
  assert.equal(dayOfTime('2026-12-05'), '2026-12-05');
  assert.ok(instantOf('2026-12-04T08:00:00+08:00') < instantOf('2026-12-04T09:00:00+08:00'));
  assert.ok(parseDay('2026-12-08') === parseDay('2026-12-07') + 1);
  assert.throws(() => parseDay('2026-02-30'), /无效日期/);
  assert.throws(() => instantOf('2026-12-05 25:00'), /无效时间/);
});

test('行程合并：相交、无间隔整日与合并后连续都属同趟，空一个整日起另算', () => {
  const journeys = groupJourneys([
    booking({ id: 'B1', startDay: '2026-12-05', endDay: '2026-12-07' }),
    booking({ id: 'B2', startDay: '2026-12-08', endDay: '2026-12-09', confirmedAt: '2026-12-01T10:00:00+08:00' }),
    booking({ id: 'B3', startDay: '2026-12-11', endDay: '2026-12-12', confirmedAt: '2026-12-01T11:00:00+08:00' }),
    booking({ id: 'B4', startDay: '2026-12-06', endDay: '2026-12-08', confirmedAt: '2026-12-01T12:00:00+08:00' }),
  ]);
  assert.equal(journeys.length, 2);
  assert.deepEqual(
    journeys.map((journey) => [journey.startDay, journey.endDay]),
    [
      ['2026-12-05', '2026-12-09'],
      ['2026-12-11', '2026-12-12'],
    ],
  );
  assert.deepEqual(journeys[0].bookings.map((item) => item.id).sort(), ['B1', 'B2', 'B4']);

  // 中间至少空一个整日的下一趟可再报；补上一段把间隙填满后，合并成一趟。
  const merged = groupJourneys([
    ...journeys.flatMap((journey) => journey.bookings),
    booking({ id: 'B5', startDay: '2026-12-10', endDay: '2026-12-10', confirmedAt: '2026-12-01T13:00:00+08:00' }),
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].startDay, merged[0].endDay], ['2026-12-05', '2026-12-12']);
});

test('归属按最早有凭证的明确同意；抵达后补的同意不能挤掉已有推荐', () => {
  const store = storeWith({
    bookings: [
      booking({ id: 'B1', sponsor: 's1', consent: 'C1', confirmedAt: '2026-12-03T09:00:00+08:00' }),
      booking({ id: 'B2', sponsor: 's2', consent: 'C2', confirmedAt: '2026-12-01T09:00:00+08:00' }),
    ],
    consents: [
      consent({ id: 'C1', sponsor: 's1', agreedAt: '2026-12-03T08:00:00+08:00' }),
      // s2 受理更早，但同意在行程首日才补上，不能挤掉 s1 的抵前同意。
      consent({ id: 'C2', travelerKey: 't1', sponsor: 's2', agreedAt: '2026-12-05T08:00:00+08:00' }),
    ],
  });
  const { plans } = analyze(store);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].attributed.booking.id, 'B1');

  // 若整趟只有抵达后补的同意，没有更早的有效推荐可挤，仍归它。
  const only = storeWith({
    bookings: [booking({ id: 'B2', sponsor: 's2', consent: 'C2' })],
    consents: [consent({ id: 'C2', travelerKey: 't1', sponsor: 's2', agreedAt: '2026-12-05T08:00:00+08:00' })],
  });
  assert.equal(analyze(only).plans[0].attributed.booking.id, 'B2');

  // 同意凭据与报备不符（送客方对不上）不算有效同意。
  const mismatched = storeWith({
    bookings: [booking({ id: 'B1', sponsor: 's1', consent: 'C9' })],
    consents: [consent({ id: 'C9', sponsor: 's9' })],
  });
  const result = analyze(mismatched);
  assert.equal(result.plans[0].attributed, null);
  assert.equal(result.plans[0].candidates[0].consentCheck.reason, '同意凭据送客方不符');
});

test('合成资料：同一游客两趟行程，归属与邻团证据', async () => {
  const store = await loadFixtureStore();
  const { plans } = analyze(store);
  const journeys = plans.filter((plan) => plan.journey.travelerKey === 'per-syn7');
  assert.equal(journeys.length, 2);

  const first = journeys[0];
  assert.deepEqual([first.journey.startDay, first.journey.endDay], ['2026-12-05', '2026-12-07']);
  assert.deepEqual(first.journey.bookings.map((booking) => booking.id).sort(), ['BA1', 'BA2', 'BA4']);
  // CX-7（12-04 08:00）早于 CX-9（09:00）与 CX-12（10:00），归属 agency-11 的 BA1。
  assert.equal(first.attributed.booking.id, 'BA1');
  assert.equal(first.attributed.booking.sponsor, 'agency-11');

  // 证据按游客与行程窗口匹配：G30 的 VI-2 已被 VI-3 撤销，VI-5 被 VI-6 撤销。
  assert.deepEqual(first.evidence.effective.map((visit) => visit.id), ['VI-1', 'VI-4', 'VI-7']);
  assert.deepEqual(
    first.evidence.revoked.map(({ record }) => record.id).sort(),
    ['VI-2', 'VI-5'],
  );

  const second = journeys[1];
  assert.deepEqual([second.journey.startDay, second.journey.endDay], ['2026-12-11', '2026-12-13']);
  assert.equal(second.attributed.booking.id, 'BA3');
  assert.equal(second.evidence.effective.length, 0);
});

test('更正按记录编号撤销，与到达先后无关；重复旧回执被拒绝', () => {
  const journey = { travelerKey: 't1', startDay: '2026-12-05', endDay: '2026-12-07' };
  // 更正先于原记录到达，原记录仍然失效。
  const outOfOrder = [
    visit({ id: 'V9', state: '撤销', corrects: 'V8', occurredAt: '2026-12-06T22:00:00+08:00' }),
    visit({ id: 'V8', place: 'overnight', occurredAt: '2026-12-06T22:00:00+08:00' }),
  ];
  const { effective, revoked } = collectEvidence(journey, outOfOrder);
  assert.equal(effective.length, 0);
  assert.equal(revoked[0].record.id, 'V8');

  // 迟到的旧回执（同一编号重传）不能加回已撤的资格。
  const store = storeWith({
    bookings: [booking({ id: 'B1' })],
    consents: [consent({ id: 'C1' })],
    visits: outOfOrder,
  });
  assert.throws(() => addRecord(store, 'visits', visit({ id: 'V8', place: 'overnight' })), /重复记录编号/);
  const { plans } = analyze(store);
  assert.equal(plans[0].evidence.effective.length, 0);
});

test('证据不按团号牵连：只认同一游客与同一连续行程窗口', () => {
  const journey = { travelerKey: 't1', startDay: '2026-12-05', endDay: '2026-12-07' };
  const { effective } = collectEvidence(journey, [
    visit({ id: 'V1', travelerKey: 't1', groupNo: 'G99' }),
    visit({ id: 'V2', travelerKey: 't2', groupNo: 'G1' }),
    visit({ id: 'V3', travelerKey: 't1', groupNo: 'G1', occurredAt: '2026-12-09T10:00:00+08:00' }),
  ]);
  assert.deepEqual(effective.map((visit) => visit.id), ['V1']);
});

test('实绩认定：起点、跨夜数、参与点与待核验提供方', async () => {
  const store = await loadFixtureStore();
  const { plans } = analyze(store);
  const first = plans.find((plan) => plan.journey.startDay === '2026-12-05');

  const ca1 = first.candidates.find((candidate) => candidate.booking.id === 'BA1');
  assert.equal(ca1.perf.origin.ok, true);
  assert.deepEqual([ca1.perf.overnights.have, ca1.perf.overnights.need], [1, 2]);
  assert.equal(ca1.perf.qualified, false);
  assert.deepEqual(ca1.perf.pendingProviders, ['旅宿']);

  // 旅宿更正撤销的是 12-06 的夜晚，与它不相干的点位（heritage、ridge）仍可用。
  const ca3 = first.candidates.find((candidate) => candidate.booking.id === 'BA4');
  assert.equal(ca3.perf.qualified, true);

  const second = plans.find((plan) => plan.journey.startDay === '2026-12-11');
  const ca2 = second.candidates.find((candidate) => candidate.booking.id === 'BA3');
  assert.equal(ca2.perf.qualified, false);
  assert.deepEqual(ca2.perf.pendingProviders, ['旅宿', '活动方']);
});

test('核发建议：排最前的活动不达标时核对其他有效同意活动；同趟锁定不重复拨款', async () => {
  const store = await loadFixtureStore();
  const { plans, adjustments } = analyze(store);
  const first = plans.find((plan) => plan.journey.startDay === '2026-12-05');

  // CA-1 跨夜不达标，核对到 CX-12 的 CA-3 合格；但同趟 award-32 已拨，行程锁定。
  assert.equal(first.proposal.booking.id, 'BA4');
  assert.equal(first.proposal.campaign.id, 'CA-3');
  assert.equal(first.award.status, '行程锁定');
  assert.deepEqual(first.award.blocking.map((item) => item.settleRef), ['award-32']);

  const second = plans.find((plan) => plan.journey.startDay === '2026-12-11');
  assert.equal(second.award.status, '无达标活动');

  // 财务能查明哪一笔需要调整：award-32 因 12-06 夜晚被撤而失去资格。
  const item = adjustments.find((entry) => entry.settleRef === 'award-32');
  assert.equal(item.action, '需要追还');
  assert.equal(item.amountCents, 24000);
  assert.match(item.holdNote, /追还确认前不释放额度/);
  assert.equal(item.perf.overnights.have, 1);

  const budget = budgetView(store, 'CA-1', analyze(store).allocations);
  assert.equal(budget.occupiedCents, 24000);
  assert.equal(budget.remainingCents, 390000 - 24000);
});

test('追还确认前不腾额度；追还确认后同趟可核发另一活动', async () => {
  const store = await loadFixtureStore();

  addRecord(store, 'refunds', refund({ id: 'ST-9', settleRef: 'award-32', state: '待追还', booking: 'BA1' }));
  let result = analyze(store);
  let first = planOf(result, 'per-syn7', '2026-12-05');
  assert.equal(first.award.status, '行程锁定');
  assert.equal(result.adjustments.find((item) => item.settleRef === 'award-32').action, '追还进行中');
  assert.equal(budgetView(store, 'CA-1', result.allocations).occupiedCents, 24000);

  addRecord(store, 'refunds', refund({ id: 'ST-10', settleRef: 'award-32', state: '已追还', booking: 'BA1' }));
  result = analyze(store);
  first = planOf(result, 'per-syn7', '2026-12-05');
  assert.equal(first.award.status, '建议核发');
  assert.equal(first.award.booking, 'BA4');
  assert.equal(first.award.amountCents, 21000);
  assert.equal(result.adjustments.length, 0);
  assert.equal(budgetView(store, 'CA-1', result.allocations).occupiedCents, 0);
});

test('旅宿回传补齐后原拨款恢复资格，无需追还', async () => {
  const store = await loadFixtureStore();
  addRecord(store, 'visits', visit({ id: 'VI-8', travelerKey: 'per-syn7', groupNo: 'G20', place: 'overnight', occurredAt: '2026-12-06T23:00:00+08:00' }));
  const result = analyze(store);
  const first = planOf(result, 'per-syn7', '2026-12-05');
  assert.equal(first.proposal.booking.id, 'BA1');
  assert.equal(first.award.status, '已拨款');
  assert.equal(result.adjustments.some((item) => item.action === '需要追还'), false);
  // 悬置的核查份额仍在，但实绩已达标，财务可结案。
  const review = result.adjustments.find((item) => item.settleRef === 'award-32');
  assert.equal(review.action, '核查中');
  assert.equal(review.qualifiesNow, true);
});

test('额度上限：已确认拨款与银行处理中金额均占额度', () => {
  const store = storeWith({
    bookings: [
      booking({ id: 'B1', travelerKey: 't1', consent: 'C1' }),
      booking({ id: 'B2', travelerKey: 't2', consent: 'C2', groupNo: 'G2' }),
      booking({ id: 'B3', travelerKey: 't3', consent: 'C3', groupNo: 'G3' }),
      booking({ id: 'B4', travelerKey: 't4', consent: 'C4', groupNo: 'G4' }),
    ],
    consents: [
      consent({ id: 'C1', travelerKey: 't1' }),
      consent({ id: 'C2', travelerKey: 't2', agreedAt: '2026-12-01T08:10:00+08:00' }),
      consent({ id: 'C3', travelerKey: 't3', agreedAt: '2026-12-01T08:20:00+08:00' }),
      consent({ id: 'C4', travelerKey: 't4', agreedAt: '2026-12-01T08:30:00+08:00' }),
    ],
    visits: ['t1', 't2', 't3', 't4'].flatMap((travelerKey, index) => [
      visit({ id: `V${index}-a`, travelerKey, place: 'heritage' }),
      visit({ id: `V${index}-b`, travelerKey, place: 'ridge', occurredAt: '2026-12-06T11:00:00+08:00' }),
      visit({ id: `V${index}-c`, travelerKey, place: 'overnight', occurredAt: '2026-12-05T22:00:00+08:00' }),
      visit({ id: `V${index}-d`, travelerKey, place: 'overnight', occurredAt: '2026-12-06T22:00:00+08:00' }),
    ]),
    refunds: [
      refund({ id: 'R1', settleRef: 'award-1', booking: 'B1', state: '已拨', confirmedCents: 24000 }),
      refund({ id: 'R2', settleRef: 'award-2', booking: 'B2', state: '银行处理中', confirmedCents: 24000 }),
    ],
  });
  // CA-1 上限 390000 不够用例太小，改用一个只剩 25000 的活动。
  store.campaigns.set('CA-9', { id: 'CA-9', originCity: '北区', overnights: 2, checkpoints: ['heritage', 'ridge'], rateCents: 24000, maxCents: 49000 });
  for (const bookingId of ['B1', 'B2', 'B3', 'B4']) {
    store.bookings.get(bookingId).campaign = 'CA-9';
  }
  for (const consentId of ['C1', 'C2', 'C3', 'C4']) {
    store.consents.get(consentId).campaign = 'CA-9';
  }
  for (const refundId of ['R1', 'R2']) {
    store.refunds.get(refundId).campaign = 'CA-9';
  }

  const result = analyze(store);
  const t3 = planOf(result, 't3', '2026-12-05');
  const t4 = planOf(result, 't4', '2026-12-05');
  // 已拨 24000 + 银行处理中 24000 = 48000，只剩 1000，t3 也挤不进。
  assert.equal(t3.award.status, '额度不足');
  assert.equal(t3.award.remainingCents, 1000);
  assert.equal(t4.award.status, '额度不足');
  assert.equal(planOf(result, 't1', '2026-12-05').award.status, '已拨款');
  assert.equal(planOf(result, 't2', '2026-12-05').award.status, '已拨款');
});
