import { dayOfTime, instantOf, parseDay } from './days.mjs';

// 财政记录上的拨款或核查状态。
export const REFUND_STATES = ['已拨', '银行处理中', '核查中', '待追还', '已追还'];

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function journeyIdOf(journey) {
  return `${journey.travelerKey}@${journey.startDay}..${journey.endDay}`;
}

// 同一游客的报备，抵离日期相交或中间没有间隔整日时视为同趟；
// 合并后仍连续的报备也并入这趟；中间至少空一个整日的下一趟另算，可再报备。
export function groupJourneys(bookings) {
  const byTraveler = new Map();
  for (const booking of bookings) {
    const list = byTraveler.get(booking.travelerKey) ?? [];
    list.push(booking);
    byTraveler.set(booking.travelerKey, list);
  }
  const journeys = [];
  for (const [travelerKey, list] of byTraveler) {
    const sorted = [...list].sort(
      (a, b) =>
        cmpStr(a.startDay, b.startDay) ||
        instantOf(a.confirmedAt) - instantOf(b.confirmedAt) ||
        cmpStr(a.id, b.id),
    );
    let current = null;
    for (const booking of sorted) {
      if (current && parseDay(booking.startDay) <= parseDay(current.endDay) + 1) {
        current.bookings.push(booking);
        if (parseDay(booking.endDay) > parseDay(current.endDay)) {
          current.endDay = booking.endDay;
        }
      } else {
        current = { travelerKey, startDay: booking.startDay, endDay: booking.endDay, bookings: [booking] };
        journeys.push(current);
      }
    }
  }
  journeys.sort((a, b) => cmpStr(a.travelerKey, b.travelerKey) || cmpStr(a.startDay, b.startDay));
  return journeys;
}

// 同意凭据须与报备的游客、送客方、活动一致，才算有凭证的明确同意。
export function checkConsent(booking, consent) {
  if (!consent) {
    return { valid: false, reason: '同意凭据缺失' };
  }
  if (consent.travelerKey !== booking.travelerKey) {
    return { valid: false, reason: '同意凭据游客不符' };
  }
  if (consent.sponsor !== booking.sponsor) {
    return { valid: false, reason: '同意凭据送客方不符' };
  }
  if (consent.campaign !== booking.campaign) {
    return { valid: false, reason: '同意凭据活动不符' };
  }
  return { valid: true };
}

// 归属排序：先按游客最早有凭证的明确同意；抵达（行程首日）之后才补的同意
// 不能挤掉当时已有的有效推荐，排在所有抵前同意之后。
function rankOrder(a, b) {
  return (
    Number(b.preArrival) - Number(a.preArrival) ||
    instantOf(a.consent.agreedAt) - instantOf(b.consent.agreedAt) ||
    instantOf(a.booking.confirmedAt) - instantOf(b.booking.confirmedAt) ||
    cmpStr(a.booking.id, b.booking.id)
  );
}

// 旅宿/活动方回传：state 为「撤销」的记录通过 corrects 撤销原记录。
// 撤销按记录编号生效，与到达先后无关——迟到的旧回执不能加回已撤的资格。
// 证据只按同一游客与同一连续行程窗口匹配，不按团号把邻团证据带过来。
export function collectEvidence(journey, visits) {
  const corrections = new Map();
  for (const visit of visits) {
    if (visit.state === '撤销' && visit.corrects) {
      corrections.set(visit.corrects, visit);
    }
  }
  const start = parseDay(journey.startDay);
  const end = parseDay(journey.endDay);
  const effective = [];
  const revoked = [];
  for (const visit of visits) {
    if (visit.state === '撤销' || visit.travelerKey !== journey.travelerKey) {
      continue;
    }
    const day = parseDay(dayOfTime(visit.occurredAt));
    if (day < start || day > end) {
      continue;
    }
    const correction = corrections.get(visit.id);
    if (correction) {
      revoked.push({ record: visit, correction });
    } else {
      effective.push(visit);
    }
  }
  effective.sort((a, b) => instantOf(a.occurredAt) - instantOf(b.occurredAt) || cmpStr(a.id, b.id));
  return { effective, revoked };
}

// 实绩认定：认定起点、跨夜数与参与点。没有证明的实绩不作达标，
// 缺口对应到要等哪个提供方核验（旅宿出跨夜记录，活动方出到点记录）。
export function assessPerformance(journey, booking, campaign, evidence) {
  const nights = new Set();
  const places = new Set();
  for (const visit of evidence) {
    if (visit.place === 'overnight') {
      nights.add(dayOfTime(visit.occurredAt));
    } else {
      places.add(visit.place);
    }
  }
  const missingCheckpoints = campaign.checkpoints.filter((place) => !places.has(place));
  const origin = { declared: booking.originCity, required: campaign.originCity, ok: booking.originCity === campaign.originCity };
  const overnights = { have: nights.size, need: campaign.overnights, ok: nights.size >= campaign.overnights };
  const checkpoints = { need: [...campaign.checkpoints], missing: missingCheckpoints, ok: missingCheckpoints.length === 0 };
  const pendingProviders = [];
  if (!overnights.ok) {
    pendingProviders.push('旅宿');
  }
  if (!checkpoints.ok) {
    pendingProviders.push('活动方');
  }
  return {
    campaign: campaign.id,
    origin,
    overnights,
    checkpoints,
    pendingProviders,
    qualified: origin.ok && overnights.ok && checkpoints.ok,
  };
}

// 财政回执：同一 settleRef 是同一笔拨付。已确认拨款及银行处理中金额均占额度；
// 追还确认之前不把钱腾给下一团，已追还到账后才释放。
export function allocations(refunds) {
  const byRef = new Map();
  for (const record of refunds) {
    let allocation = byRef.get(record.settleRef);
    if (!allocation) {
      allocation = { settleRef: record.settleRef, records: [], principal: 0, recovered: 0, states: new Set() };
      byRef.set(record.settleRef, allocation);
    }
    allocation.records.push(record);
    allocation.states.add(record.state);
    if (record.state === '已追还') {
      allocation.recovered += record.confirmedCents;
    } else {
      allocation.principal = Math.max(allocation.principal, record.confirmedCents);
    }
  }
  for (const allocation of byRef.values()) {
    allocation.occupied = Math.max(0, allocation.principal - allocation.recovered);
    allocation.live = allocation.occupied > 0;
    allocation.underReview = allocation.states.has('核查中');
    allocation.clawbackPending = allocation.states.has('待追还') && allocation.recovered < allocation.principal;
    allocation.campaign = allocation.records[0].campaign;
    allocation.bookings = [...new Set(allocation.records.map((record) => record.booking))];
  }
  return byRef;
}

// 全量分析：逐趟行程定归属、核实绩，再给出核发建议。
// 报备阶段排在最前的活动未达到实绩条件时，仍核对其他有有效同意的活动；
// 多个活动都符合时，以游客最早有效同意的合格活动为准。
export function analyze(state) {
  const allocs = allocations([...state.refunds.values()]);
  const visits = [...state.visits.values()];
  const journeys = groupJourneys([...state.bookings.values()]);

  const plans = journeys.map((journey) => {
    const evidence = collectEvidence(journey, visits);
    const candidates = journey.bookings.map((booking) => {
      const consent = state.consents.get(booking.consent) ?? null;
      const consentCheck = checkConsent(booking, consent);
      const campaign = state.campaigns.get(booking.campaign) ?? null;
      const perf = campaign ? assessPerformance(journey, booking, campaign, evidence.effective) : null;
      return {
        booking,
        consentCheck,
        consent: consentCheck.valid ? consent : null,
        preArrival: consentCheck.valid ? dayOfTime(consent.agreedAt) < journey.startDay : null,
        campaign,
        perf,
        qualified: consentCheck.valid && Boolean(perf && perf.qualified),
      };
    });
    const ranked = candidates.filter((candidate) => candidate.consentCheck.valid).sort(rankOrder);
    const attributed = ranked[0] ?? null;
    const proposal = ranked.find((candidate) => candidate.qualified) ?? null;
    const journeyAllocs = [...allocs.values()].filter((allocation) =>
      allocation.bookings.some((id) => journey.bookings.some((booking) => booking.id === id)),
    );
    return { journey, evidence, candidates, attributed, proposal, allocations: journeyAllocs, award: null };
  });

  const occupied = new Map();
  for (const campaign of state.campaigns.values()) {
    let sum = 0;
    for (const allocation of allocs.values()) {
      if (allocation.campaign === campaign.id) {
        sum += allocation.occupied;
      }
    }
    occupied.set(campaign.id, sum);
  }

  const proposed = plans.filter((plan) => plan.proposal).sort((a, b) => rankOrder(a.proposal, b.proposal));
  for (const plan of proposed) {
    const { proposal } = plan;
    const live = plan.allocations.filter((allocation) => allocation.live || allocation.clawbackPending);
    const same = live.filter(
      (allocation) => allocation.campaign === proposal.booking.campaign && allocation.bookings.includes(proposal.booking.id),
    );
    if (same.length > 0) {
      plan.award = { status: '已拨款', settleRefs: same.map((allocation) => allocation.settleRef) };
      continue;
    }
    // 同趟已有款在银行处理或等待追还时，不能同时拨给另一活动；其他行程照常核发。
    if (live.length > 0) {
      plan.award = {
        status: '行程锁定',
        reason: '同趟行程已有拨款在银行处理或等待追还，不能同时拨给另一活动',
        blocking: live.map((allocation) => ({ settleRef: allocation.settleRef, campaign: allocation.campaign, states: [...allocation.states] })),
      };
      continue;
    }
    const campaign = proposal.campaign;
    const used = occupied.get(campaign.id) ?? 0;
    if (used + campaign.rateCents > campaign.maxCents) {
      plan.award = { status: '额度不足', remainingCents: campaign.maxCents - used };
      continue;
    }
    occupied.set(campaign.id, used + campaign.rateCents);
    plan.award = {
      status: '建议核发',
      amountCents: campaign.rateCents,
      booking: proposal.booking.id,
      campaign: campaign.id,
      sponsor: proposal.booking.sponsor,
      consent: proposal.consent.id,
    };
  }
  for (const plan of plans) {
    if (!plan.award) {
      plan.award = { status: '无达标活动' };
    }
  }

  const adjustments = findAdjustments(plans, allocs);
  return { plans, allocations: allocs, adjustments };
}

// 财务核查：已拨奖励因更正失去资格时保留原拨付记录，追还确认前不释放额度。
export function findAdjustments(plans, allocs) {
  const planByBooking = new Map();
  for (const plan of plans) {
    for (const booking of plan.journey.bookings) {
      planByBooking.set(booking.id, plan);
    }
  }
  const items = [];
  for (const allocation of allocs.values()) {
    if (!allocation.live && !allocation.clawbackPending) {
      continue;
    }
    const bookingId = allocation.bookings[0];
    const plan = planByBooking.get(bookingId);
    const candidate = plan?.candidates.find((c) => c.booking.id === bookingId && c.booking.campaign === allocation.campaign);
    const qualifiesNow = Boolean(candidate?.qualified);
    const reasons = allocation.records.flatMap((record) => (record.state === '核查中' ? record.reasons ?? [] : []));
    if (!qualifiesNow) {
      items.push({
        settleRef: allocation.settleRef,
        booking: bookingId,
        campaign: allocation.campaign,
        amountCents: allocation.occupied,
        qualifiesNow,
        action: allocation.clawbackPending ? '追还进行中' : '需要追还',
        holdNote: '保留原拨付记录，追还确认前不释放额度',
        reason: plan ? '行程实绩不再满足资格' : '报备记录缺失',
        perf: candidate?.perf ?? null,
        reasons,
      });
    } else if (allocation.underReview) {
      items.push({
        settleRef: allocation.settleRef,
        booking: bookingId,
        campaign: allocation.campaign,
        amountCents: allocation.occupied,
        qualifiesNow,
        action: '核查中',
        reasons,
      });
    }
  }
  return items;
}

export function budgetView(state, campaignId, allocs) {
  const campaign = state.campaigns.get(campaignId);
  if (!campaign) {
    return null;
  }
  const breakdown = { 已拨: 0, 银行处理中: 0, 核查中: 0, 待追还: 0, 已追还: 0 };
  let occupiedCents = 0;
  for (const allocation of allocs.values()) {
    if (allocation.campaign !== campaignId) {
      continue;
    }
    occupiedCents += allocation.occupied;
    for (const record of allocation.records) {
      breakdown[record.state] += record.confirmedCents;
    }
  }
  return {
    campaign: campaignId,
    maxCents: campaign.maxCents,
    rateCents: campaign.rateCents,
    occupiedCents,
    remainingCents: campaign.maxCents - occupiedCents,
    breakdown,
  };
}
