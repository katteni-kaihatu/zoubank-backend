import { BadRequestException } from '@nestjs/common';

const DAY = 86400000;
const UNIT = 10n ** 30n;
export const tokyoDate = (date: Date) =>
  new Date(date.getTime() + 9 * 3600000).toISOString().slice(0, 10);

export function amount(value: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,30}))?$/.exec(value);
  if (!match) throw new Error('Invalid ledger amount');
  const result =
    BigInt(match[2]) * UNIT + BigInt((match[3] ?? '').padEnd(30, '0'));
  return match[1] ? -result : result;
}

export function decimal(value: bigint): string {
  const digits = (value < 0n ? -value : value).toString().padStart(31, '0');
  const fraction = digits.slice(-30).replace(/0+$/, '');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -30)}${fraction ? '.' + fraction : ''}`;
}

export function activityPeriod(query: Record<string, unknown>) {
  const period = query.period ?? '30';
  if (
    Object.keys(query).some((key) => key !== 'period') ||
    typeof period !== 'string' ||
    !['7', '30', '90', 'month', 'all'].includes(period)
  )
    throw new BadRequestException('Invalid period');
  return period;
}

export function transactionPage(query: Record<string, unknown>) {
  if (
    Object.keys(query).some(
      (key) => !['direction', 'limit', 'cursor'].includes(key),
    )
  )
    throw new BadRequestException('Invalid pagination');
  const direction = query.direction ?? 'all';
  if (!['all', 'incoming', 'outgoing'].includes(direction as string))
    throw new BadRequestException('Invalid direction');
  const integer = (value: unknown, maximum: number) => {
    if (
      typeof value !== 'string' ||
      !/^[1-9]\d*$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) > maximum
    )
      throw new BadRequestException('Invalid pagination');
    return Number(value);
  };
  return {
    direction,
    limit: query.limit === undefined ? 20 : integer(query.limit, 100),
    cursor:
      query.cursor === undefined
        ? undefined
        : integer(query.cursor, 2147483647),
  };
}

export function activityBuckets(start: string, end: string) {
  const first = Date.parse(start + 'T00:00:00Z');
  const last = Date.parse(end + 'T00:00:00Z');
  const length = Math.round((last - first) / DAY) + 1;
  const granularity = length <= 180 ? 'day' : length <= 1260 ? 'week' : 'month';
  const firstMonth =
    new Date(first).getUTCFullYear() * 12 + new Date(first).getUTCMonth();
  const lastMonth =
    new Date(last).getUTCFullYear() * 12 + new Date(last).getUTCMonth();
  const step =
    granularity === 'month'
      ? Math.ceil((lastMonth - firstMonth + 1) / 180)
      : granularity === 'week'
        ? 7
        : 1;
  const count =
    granularity === 'month'
      ? Math.ceil((lastMonth - firstMonth + 1) / step)
      : Math.ceil(length / step);
  const key = (time: number) => new Date(time).toISOString().slice(0, 10);
  return {
    granularity,
    step,
    firstMonth,
    buckets: Array.from({ length: count }, (_, index) => {
      const month = firstMonth + index * step;
      const at =
        granularity === 'month'
          ? Date.UTC(Math.floor(month / 12), month % 12, 1)
          : first + index * step * DAY;
      const next =
        granularity === 'month'
          ? Date.UTC(Math.floor((month + step) / 12), (month + step) % 12, 1)
          : at + step * DAY;
      return {
        date: key(Math.max(first, at)),
        endDate: key(Math.min(last, next - DAY)),
      };
    }),
  };
}
