import type { Account } from '../../../shared/types/entities.js';
import type { AccountView } from '../../../shared/types/api.js';

/** 응답용 계정 요약(uid·이메일 제외). 시각은 ISO 문자열. */
export function toAccountView(account: Account): AccountView {
  return {
    kind: account.kind,
    timezone: account.timezone,
    created_at: account.created_at.toDate().toISOString(),
    recording_consent_at: account.recording_consent_at ? account.recording_consent_at.toDate().toISOString() : null,
    recording_consent_version: account.recording_consent_version,
    active_curriculum: account.active_curriculum,
    active_curriculum_changed_at: account.active_curriculum_changed_at.toDate().toISOString(),
    last_seen_date: account.last_seen_date,
    status: account.status,
  };
}
