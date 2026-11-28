import { dayOfTime, instantOf, parseDay } from './days.mjs';
import { REFUND_STATES } from './domain.mjs';
import { readRecords } from './records.mjs';

export class IntakeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function createStore(seed = {}) {
  return {
    campaigns: new Map((seed.campaigns ?? []).map((record) => [record.id, record])),
    bookings: new Map((seed.bookings ?? []).map((record) => [record.id, record])),
    consents: new Map((seed.consents ?? []).map((record) => [record.id, record])),
    visits: new Map((seed.visits ?? []).map((record) => [record.id, record])),
    refunds: new Map((seed.refunds ?? []).map((record) => [record.id, record])),
  };
}

export async function loadFixtureStore() {
  const [campaign, booking, consent, visit, refund] = await Promise.all([
    readRecords('campaign'),
    readRecords('booking'),
    readRecords('consent'),
    readRecords('visit'),
    readRecords('refund'),
  ]);
  const store = createStore();
  for (const record of campaign) {
    const problems = validateCampaign(record);
    if (problems.length) {
      throw new IntakeError(`活动资料 ${record?.id ?? '?'}：${problems.join('；')}`);
    }
    store.campaigns.set(record.id, record);
  }
  for (const [kind, records] of [
    ['bookings', booking],
    ['consents', consent],
    ['visits', visit],
    ['refunds', refund],
  ]) {
    for (const record of records) {
      addRecord(store, kind, record);
    }
  }
  return store;
}

const VALIDATORS = {
  bookings: validateBooking,
  consents: validateConsent,
  visits: validateVisit,
  refunds: validateRefund,
};

export function validateRecord(store, kind, record) {
  const validate = VALIDATORS[kind];
  if (!validate) {
    throw new IntakeError(`未知资料类型：${kind}`, 404);
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new IntakeError('记录须为 JSON 对象');
  }
  const problems = validate(store, record);
  if (problems.length) {
    throw new IntakeError(`${record.id ?? '?'}：${problems.join('；')}`);
  }
  if (store[kind].has(record.id)) {
    throw new IntakeError(`重复记录编号：${record.id}`, 409);
  }
}

export function insertRecord(store, kind, record) {
  store[kind].set(record.id, record);
  return record;
}

export function addRecord(store, kind, record) {
  validateRecord(store, kind, record);
  return insertRecord(store, kind, record);
}

function missing(record, fields) {
  return fields
    .filter((field) => record[field] === undefined || record[field] === null || record[field] === '')
    .map((field) => `缺少字段 ${field}`);
}

function checkDay(problems, field, value) {
  try {
    parseDay(value);
  } catch (error) {
    problems.push(`${field} ${error.message}`);
  }
}

function checkTime(problems, field, value) {
  try {
    instantOf(value);
    dayOfTime(value);
  } catch (error) {
    problems.push(`${field} ${error.message}`);
  }
}

function validateCampaign(record) {
  const problems = missing(record, ['id', 'originCity', 'overnights', 'checkpoints', 'rateCents', 'maxCents']);
  if (problems.length) {
    return problems;
  }
  if (!Array.isArray(record.checkpoints)) {
    problems.push('checkpoints 须为数组');
  }
  if (!Number.isInteger(record.overnights) || record.overnights < 0) {
    problems.push('overnights 须为非负整数');
  }
  if (!Number.isInteger(record.rateCents) || record.rateCents < 0) {
    problems.push('rateCents 须为非负整数');
  }
  if (!Number.isInteger(record.maxCents) || record.maxCents < 0) {
    problems.push('maxCents 须为非负整数');
  }
  return problems;
}

function validateBooking(store, record) {
  const problems = missing(record, [
    'id',
    'campaign',
    'travelerKey',
    'sponsor',
    'groupNo',
    'confirmedAt',
    'startDay',
    'endDay',
    'consent',
    'originCity',
  ]);
  if (problems.length) {
    return problems;
  }
  if (!store.campaigns.has(record.campaign)) {
    problems.push(`未知活动：${record.campaign}`);
  }
  checkDay(problems, 'startDay', record.startDay);
  checkDay(problems, 'endDay', record.endDay);
  try {
    if (parseDay(record.endDay) < parseDay(record.startDay)) {
      problems.push('endDay 早于 startDay');
    }
  } catch {
    // 日期格式问题已在上面记录
  }
  checkTime(problems, 'confirmedAt', record.confirmedAt);
  return problems;
}

function validateConsent(store, record) {
  const problems = missing(record, ['id', 'travelerKey', 'sponsor', 'campaign', 'agreedAt']);
  if (problems.length) {
    return problems;
  }
  if (!store.campaigns.has(record.campaign)) {
    problems.push(`未知活动：${record.campaign}`);
  }
  checkTime(problems, 'agreedAt', record.agreedAt);
  return problems;
}

function validateVisit(store, record) {
  const problems = missing(record, ['id', 'travelerKey', 'groupNo', 'place', 'occurredAt', 'state']);
  if (problems.length) {
    return problems;
  }
  if (!['核验', '撤销'].includes(record.state)) {
    problems.push(`未知记录状态：${record.state}`);
  }
  if (record.state === '撤销' && !record.corrects) {
    problems.push('撤销记录须指明 corrects');
  }
  checkTime(problems, 'occurredAt', record.occurredAt);
  if (record.reportedAt !== undefined) {
    checkTime(problems, 'reportedAt', record.reportedAt);
  }
  return problems;
}

function validateRefund(store, record) {
  const problems = missing(record, ['id', 'settleRef', 'campaign', 'confirmedCents', 'state', 'travelerKey', 'booking']);
  if (problems.length) {
    return problems;
  }
  if (!store.campaigns.has(record.campaign)) {
    problems.push(`未知活动：${record.campaign}`);
  }
  if (!REFUND_STATES.includes(record.state)) {
    problems.push(`未知拨款状态：${record.state}`);
  }
  if (!Number.isInteger(record.confirmedCents) || record.confirmedCents < 0) {
    problems.push('confirmedCents 须为非负整数');
  }
  if (record.reasons !== undefined && !Array.isArray(record.reasons)) {
    problems.push('reasons 须为数组');
  }
  return problems;
}
