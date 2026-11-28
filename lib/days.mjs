const DAY_MS = 86_400_000;

// 行程期以本地日历日（YYYY-MM-DD）计，抵离日期比较不依赖运行环境时区。
export function parseDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new TypeError(`日期须为 YYYY-MM-DD：${day}`);
  }
  const [year, month, date] = day.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, date);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== date) {
    throw new TypeError(`无效日期：${day}`);
  }
  return ms / DAY_MS;
}

const TIME_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/;

function splitTime(value, what) {
  if (typeof value !== 'string') {
    throw new TypeError(`${what}须为字符串`);
  }
  const match = TIME_RE.exec(value.trim());
  if (!match) {
    throw new TypeError(`无法识别的${what}：${value}`);
  }
  const [, day, hh = '0', mm = '0', ss = '0', zone] = match;
  parseDay(day);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new TypeError(`无效${what}：${value}`);
  }
  return { day, hour, minute, second, zone };
}

// 时刻所属的日历日：按来源记录时使用的偏移（或 Z 表示 UTC）取其落款日期。
export function dayOfTime(value) {
  return splitTime(value, '时间').day;
}

// 时刻的绝对先后，用于同意时间、受理时间排序；无偏移的时刻按 UTC 处理。
export function instantOf(value) {
  const { day, hour, minute, second, zone } = splitTime(value, '时间');
  const [year, month, date] = day.split('-').map(Number);
  const base = Date.UTC(year, month - 1, date, hour, minute, second);
  if (!zone || zone === 'Z') {
    return base;
  }
  const zm = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  const offset = (Number(zm[2]) * 60 + Number(zm[3])) * 60_000;
  return zm[1] === '+' ? base - offset : base + offset;
}
