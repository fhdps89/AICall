export type KstDate = string;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^(\d{2}):(\d{2})$/;

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * KST(UTC+9, 서머타임 없음) 기준 날짜 'YYYY-MM-DD'. 날짜 경계는 KST 00:00.
 */
export function kstDate(now: Date): KstDate {
  const ms = now.getTime();
  if (!Number.isFinite(ms)) {
    throw new RangeError('kstDate: invalid Date');
  }
  const shifted = new Date(ms + KST_OFFSET_MS);
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1, 2)}-${pad(shifted.getUTCDate(), 2)}`;
}

/**
 * KST 날짜와 'HH:mm' 벽시계 시각에 해당하는 UTC 시점.
 */
export function kstAt(date: KstDate, hhmm: string): Date {
  const dateMatch = DATE_RE.exec(date);
  if (!dateMatch) {
    throw new RangeError(`kstAt: invalid date format: ${date}`);
  }
  const timeMatch = HHMM_RE.exec(hhmm);
  if (!timeMatch) {
    throw new RangeError(`kstAt: invalid time format: ${hhmm}`);
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) {
    throw new RangeError(`kstAt: out of range: ${date} ${hhmm}`);
  }
  const result = new Date(Date.UTC(year, month - 1, day, hour, minute) - KST_OFFSET_MS);
  // 2월 30일처럼 없는 날짜는 Date.UTC가 다음 달로 넘기므로 왕복 비교로 거부한다.
  if (kstDate(result) !== date) {
    throw new RangeError(`kstAt: nonexistent date: ${date}`);
  }
  return result;
}
