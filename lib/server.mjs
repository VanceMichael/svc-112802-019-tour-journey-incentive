import { createServer } from 'node:http';
import { analyze, budgetView, journeyIdOf } from './domain.mjs';
import { IntakeError, insertRecord, loadFixtureStore, validateRecord } from './store.mjs';

const MAX_BODY_BYTES = 1_000_000;

export function createService(store) {
  return createServer((req, res) => {
    handle(req, res, store).catch((error) => {
      const status = Number.isInteger(error.status) ? error.status : 500;
      sendJson(res, status, { error: error.message });
    });
  });
}

async function handle(req, res, store) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (req.method === 'GET' && parts.length === 1 && parts[0] === 'health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && parts[0] === 'intake' && parts.length === 2) {
    requireRole(req, 'platform');
    const body = await readBody(req);
    sendJson(res, 200, intake(store, parts[1], body));
    return;
  }

  if (req.method === 'GET' && parts[0] === 'agency' && parts[1] && parts[2] === 'bookings') {
    const sponsor = requireSponsor(req, parts[1]);
    if (parts.length === 3) {
      sendJson(res, 200, agencyList(store, sponsor));
      return;
    }
    if (parts.length === 4) {
      sendJson(res, 200, agencyOne(store, sponsor, parts[3]));
      return;
    }
  }

  if (req.method === 'GET' && parts[0] === 'audit') {
    requireRole(req, 'regulator');
    if (parts[1] === 'journeys' && parts.length === 3) {
      sendJson(res, 200, auditJourneys(store, parts[2]));
      return;
    }
    if (parts[1] === 'budget' && parts.length === 3) {
      sendJson(res, 200, auditBudget(store, parts[2]));
      return;
    }
    if (parts[1] === 'adjustments' && parts.length === 2) {
      sendJson(res, 200, auditAdjustments(store));
      return;
    }
  }

  throw new IntakeError('没有此接口', 404);
}

// —— 接入：送客报备、游客同意、旅宿/活动方回传、财政发款回执 ——

function intake(store, kind, body) {
  const records = Array.isArray(body) ? body : [body];
  if (!records.length || records.some((record) => record === null || typeof record !== 'object' || Array.isArray(record))) {
    throw new IntakeError('请求体须为记录或记录数组');
  }
  const before = analyze(store);
  for (const record of records) {
    validateRecord(store, kind, record);
  }
  for (const record of records) {
    insertRecord(store, kind, record);
  }
  const after = analyze(store);
  const added = records.map((record) => record.id);
  if (kind === 'bookings') {
    return bookingReport(store, before, after, added);
  }
  if (kind === 'consents') {
    return consentReport(before, after, added);
  }
  if (kind === 'visits') {
    return visitReport(after, added);
  }
  if (kind === 'refunds') {
    return refundReport(store, after, records);
  }
  throw new IntakeError(`未知资料类型：${kind}`, 404);
}

// 报备回执：让送客方在带团前发现归属冲突；平台可看到归属被挤掉的报备以便通知。
function bookingReport(store, before, after, added) {
  const beforeAttr = new Map();
  for (const plan of before.plans) {
    for (const booking of plan.journey.bookings) {
      beforeAttr.set(booking.id, plan.attributed?.booking.id ?? null);
    }
  }
  const addedSet = new Set(added);
  const affected = after.plans.filter((plan) => plan.journey.bookings.some((booking) => addedSet.has(booking.id)));
  const displaced = new Set();
  for (const plan of affected) {
    const now = plan.attributed?.booking.id ?? null;
    for (const booking of plan.journey.bookings) {
      const was = beforeAttr.get(booking.id);
      if (was && was !== now) {
        displaced.add(was);
      }
    }
  }
  const results = [];
  for (const plan of affected) {
    for (const booking of plan.journey.bookings) {
      if (!addedSet.has(booking.id)) {
        continue;
      }
      const attributed = plan.attributed?.booking ?? null;
      results.push({
        id: booking.id,
        journey: journeyIdOf(plan.journey),
        window: { startDay: plan.journey.startDay, endDay: plan.journey.endDay },
        attributed: attributed ? (attributed.id === booking.id ? 'self' : 'other') : 'none',
        conflict: new Set(plan.journey.bookings.map((item) => item.sponsor)).size > 1,
      });
    }
  }
  return { added, results, displaced: [...displaced] };
}

function consentReport(before, after, added) {
  const beforeAttr = new Map(before.plans.map((plan) => [journeyIdOf(plan.journey), plan.attributed?.booking.id ?? null]));
  const changed = [];
  for (const plan of after.plans) {
    const id = journeyIdOf(plan.journey);
    const now = plan.attributed?.booking.id ?? null;
    const was = beforeAttr.get(id) ?? null;
    if (was !== now) {
      changed.push({ journey: id, from: was, to: now });
    }
  }
  return { added, attributionChanged: changed };
}

// 旅宿/活动方回传（含更正）后，立即给出受影响的行程和财政需要调整的拨款。
function visitReport(after, added) {
  const addedSet = new Set(added);
  const affectedJourneys = after.plans
    .filter(
      (plan) =>
        plan.evidence.effective.some((visit) => addedSet.has(visit.id)) ||
        plan.evidence.revoked.some(({ record, correction }) => addedSet.has(record.id) || addedSet.has(correction.id)),
    )
    .map((plan) => journeyIdOf(plan.journey));
  return { added, affectedJourneys, adjustments: after.adjustments };
}

function refundReport(store, after, records) {
  const campaigns = [...new Set(records.map((record) => record.campaign))];
  return {
    added: records.map((record) => record.id),
    budgets: campaigns.map((campaignId) => budgetView(store, campaignId, after.allocations)),
    adjustments: after.adjustments,
  };
}

// —— 旅行社查询：只能以自家推荐凭证查询自己是否归属，看不到竞争方报备资料 ——

function agencyList(store, sponsor) {
  const { plans } = analyze(store);
  const bookings = [];
  for (const plan of plans) {
    if (plan.journey.bookings.some((booking) => booking.sponsor === sponsor)) {
      bookings.push(...agencyView(plan, sponsor));
    }
  }
  return { sponsor, bookings };
}

function agencyOne(store, sponsor, bookingId) {
  const booking = store.bookings.get(bookingId);
  if (!booking || booking.sponsor !== sponsor) {
    throw new IntakeError('没有此编号的报备', 404);
  }
  const { plans } = analyze(store);
  const plan = plans.find((item) => item.journey.bookings.some((item2) => item2.id === bookingId));
  return agencyView(plan, sponsor)[0];
}

function agencyView(plan, sponsor) {
  const attributed = plan.attributed?.booking ?? null;
  const conflict = new Set(plan.journey.bookings.map((booking) => booking.sponsor)).size > 1;
  return plan.journey.bookings
    .filter((booking) => booking.sponsor === sponsor)
    .map((booking) => {
      const candidate = plan.candidates.find((item) => item.booking.id === booking.id);
      const ownAllocs = plan.allocations.filter((allocation) => allocation.bookings.includes(booking.id));
      const view = {
        id: booking.id,
        campaign: booking.campaign,
        groupNo: booking.groupNo,
        window: { startDay: plan.journey.startDay, endDay: plan.journey.endDay },
        conflict,
        attributed: attributed ? (attributed.id === booking.id ? 'self' : 'other') : 'none',
        consentValid: candidate?.consentCheck.valid ?? false,
        consentProblem: candidate?.consentCheck.valid ? undefined : candidate?.consentCheck.reason,
        performance: candidate?.perf
          ? {
              qualified: candidate.qualified,
              originOk: candidate.perf.origin.ok,
              overnights: candidate.perf.overnights,
              missingCheckpoints: candidate.perf.checkpoints.missing,
              pendingProviders: candidate.perf.pendingProviders,
            }
          : null,
        award: {
          proposal: plan.award?.booking === booking.id ? plan.award.status : null,
          records: ownAllocs.map((allocation) => ({
            settleRef: allocation.settleRef,
            states: [...allocation.states],
            occupiedCents: allocation.occupied,
          })),
        },
        journeyLocked: plan.award?.status === '行程锁定',
      };
      view.remedy = remedyFor(view);
      return view;
    });
}

function remedyFor(view) {
  if (!view.consentValid) {
    return '同意凭据无效或缺失：可补交凭证，但抵达后补的同意不能挤掉当时已有的有效推荐';
  }
  if (view.attributed === 'other') {
    return '归属未判给本方：如持有游客更早的有效同意凭证，可向平台申辩';
  }
  if (view.attributed === 'none') {
    return '本趟行程暂无任何有效归属，可待凭据补齐后复核';
  }
  if (view.performance && !view.performance.qualified && view.performance.pendingProviders.length > 0) {
    return `等待提供方核验：${view.performance.pendingProviders.join('、')}`;
  }
  if (view.journeyLocked) {
    return '同趟行程有拨款在银行处理或等待追还，需等财政确认后方可核发';
  }
  return null;
}

// —— 主管部门核查 ——

function auditJourneys(store, travelerKey) {
  const { plans } = analyze(store);
  const mine = plans.filter((plan) => plan.journey.travelerKey === travelerKey);
  if (!mine.length) {
    throw new IntakeError('没有此游客的行程', 404);
  }
  return { travelerKey, journeys: mine.map(journeyView) };
}

function journeyView(plan) {
  return {
    journey: journeyIdOf(plan.journey),
    travelerKey: plan.journey.travelerKey,
    window: { startDay: plan.journey.startDay, endDay: plan.journey.endDay },
    bookings: plan.candidates.map((candidate) => ({
      id: candidate.booking.id,
      sponsor: candidate.booking.sponsor,
      campaign: candidate.booking.campaign,
      groupNo: candidate.booking.groupNo,
      confirmedAt: candidate.booking.confirmedAt,
      consent: candidate.booking.consent,
      consentValid: candidate.consentCheck.valid,
      consentProblem: candidate.consentCheck.valid ? undefined : candidate.consentCheck.reason,
      consentAgreedAt: candidate.consent?.agreedAt,
      preArrivalConsent: candidate.preArrival ?? undefined,
    })),
    attributedBooking: plan.attributed?.booking.id ?? null,
    evidence: {
      effective: plan.evidence.effective.map((visit) => ({
        id: visit.id,
        place: visit.place,
        occurredAt: visit.occurredAt,
        groupNo: visit.groupNo,
      })),
      revoked: plan.evidence.revoked.map(({ record, correction }) => ({
        id: record.id,
        place: record.place,
        occurredAt: record.occurredAt,
        revokedBy: correction.id,
      })),
    },
    performance: plan.candidates
      .filter((candidate) => candidate.perf)
      .map((candidate) => ({
        booking: candidate.booking.id,
        campaign: candidate.booking.campaign,
        qualified: candidate.qualified,
        originOk: candidate.perf.origin.ok,
        overnights: candidate.perf.overnights,
        missingCheckpoints: candidate.perf.checkpoints.missing,
        pendingProviders: candidate.perf.pendingProviders,
      })),
    award: plan.award,
    allocations: plan.allocations.map((allocation) => ({
      settleRef: allocation.settleRef,
      campaign: allocation.campaign,
      occupiedCents: allocation.occupied,
      states: [...allocation.states],
      records: allocation.records.map((record) => record.id),
    })),
  };
}

function auditBudget(store, campaignId) {
  const { allocations } = analyze(store);
  const view = budgetView(store, campaignId, allocations);
  if (!view) {
    throw new IntakeError(`未知活动：${campaignId}`, 404);
  }
  return view;
}

function auditAdjustments(store) {
  const { plans, allocations, adjustments } = analyze(store);
  return {
    adjustments,
    lockedJourneys: plans.filter((plan) => plan.award?.status === '行程锁定').map((plan) => journeyIdOf(plan.journey)),
    budgets: [...store.campaigns.keys()].map((campaignId) => budgetView(store, campaignId, allocations)),
  };
}

// —— 基础件 ——

function requireRole(req, ...roles) {
  const role = req.headers['x-actor-role'];
  if (!roles.includes(role)) {
    throw new IntakeError('无权访问：缺少或错误的 x-actor-role', 403);
  }
  return role;
}

function requireSponsor(req, sponsor) {
  requireRole(req, 'agency');
  if (req.headers['x-actor-sponsor'] !== sponsor) {
    throw new IntakeError('只能以自家送客方身份查询', 403);
  }
  return sponsor;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new IntakeError('请求体过大', 413);
    }
    chunks.push(chunk);
  }
  if (!chunks.length) {
    throw new IntakeError('请求体须为 JSON', 400);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new IntakeError('请求体须为 JSON', 400);
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

if (import.meta.main) {
  const store = await loadFixtureStore();
  const server = createService(store);
  const port = Number(process.env.PORT ?? 8080);
  server.listen(port, () => {
    console.log(`引客奖励核查服务已启动：http://localhost:${port}`);
  });
}
