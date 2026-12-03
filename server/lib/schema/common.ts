import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { OPS_ALERT_CODES } from '../../../shared/types/common.js';
import { ULID_PATTERN } from '../ulid.js';

export const TimestampSchema = z.instanceof(Timestamp);

export const UlidSchema = z.string().regex(ULID_PATTERN, 'invalid ULID');

const KST_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 'YYYY-MM-DD' 형식이고 실제로 있는 날짜(2월 30일 거부). */
export function isKstDateString(value: string): boolean {
  const match = KST_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

export const KstDateSchema = z.string().refine(isKstDateString, 'invalid KstDate');

export const AccountKindSchema = z.enum(['real', 'test']);
export const CurriculumIdSchema = z.enum(['us_travel', 'opic']);
export const OpsAlertCodeSchema = z.enum(OPS_ALERT_CODES);

export const NonEmptyString = z.string().min(1);
export const NonNegativeInt = z.number().int().nonnegative();
export const NonNegativeNumber = z.number().finite().nonnegative();
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'invalid sha256 hex');
