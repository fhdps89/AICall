import type { Timestamp } from 'firebase-admin/firestore';

export type Ts = Timestamp; // 서버 저장 시각
export type KstDate = string; // 'YYYY-MM-DD', kstDate(now)로만 생성
export type Ulid = string; // 26자 Crockford Base32 ULID
export type AccountKind = 'real' | 'test';
export type CurriculumId = 'us_travel' | 'opic';

export const OPS_ALERT_CODES = [
  'DRIVE_AUTH_FAILED',
  'DRIVE_UPLOAD_FAILED',
  'DRIVE_VERIFY_FAILED',
  'DRIVE_API_UNAVAILABLE',
  'DRIVE_QUOTA',
  'DRIVE_DELETE_FAILED',
  'LECTURE_FAILED',
  'DELIVERY_MISSED',
  'REVIEW_COMMIT_FAILED',
  'INSTRUCTION_MISSING',
  'STT_FAILED',
  'INTERNAL_AUTH_FAILED',
  'QUOTA_90',
  'COST_CAP',
] as const;
export type OpsAlertCode = (typeof OPS_ALERT_CODES)[number]; // 고정 14종, 임의 추가 금지
