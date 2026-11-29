import { zonedDateKey } from "../../data/timeZone";

export interface DailyOverrideStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * UTC 밀리초 타임스탬프를 `timeZone`(프로필 시간대, 기본 Asia/Seoul) 기준 'YYYY-MM-DD' 문자열로 변환한다.
 * 시간대를 주지 않으면 예전과 같은 KST(UTC+9) 날짜다. 홈 화면의 요일 계산과 같은 헬퍼를 쓴다(PG-10).
 */
export function kstDateKey(nowMs: number, timeZone?: string | null): string {
  return zonedDateKey(nowMs, timeZone);
}

/**
 * 사용자별 오늘 트랙 선택 저장 키를 만든다.
 */
export function overrideStorageKey(userId: string): string {
  return `onecall_today_track_override:${userId}`;
}

/**
 * 오늘(프로필 시간대 기준) 선택한 트랙 ID를 저장소에서 읽는다.
 * 깨졌거나 지난 날짜의 값은 정리(removeItem)하고 null을 반환한다.
 * `keepStale`이면 날짜가 다른 값은 지우지 않고 null만 돌려준다: 프로필 시간대가 아직 안 읽힌 첫 화면에서
 * 기본 KST로 계산한 날짜가 틀려 다른 시간대 사용자의 유효한 선택을 지우는 일을 막는다(PG-10).
 */
export function loadDailyOverride(
  storage: DailyOverrideStorage,
  userId: string,
  nowMs: number,
  validGoalIds?: string[],
  timeZone?: string | null,
  keepStale = false
): string | null {
  if (!userId) return null;
  const key = overrideStorageKey(userId);
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      storage.removeItem(key);
      return null;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      storage.removeItem(key);
      return null;
    }

    const record = parsed as { date?: unknown; goalId?: unknown };
    if (
      typeof record.date !== "string" ||
      typeof record.goalId !== "string" ||
      record.goalId.length === 0
    ) {
      storage.removeItem(key);
      return null;
    }
    if (record.date !== kstDateKey(nowMs, timeZone)) {
      if (!keepStale) storage.removeItem(key);
      return null;
    }

    if (validGoalIds !== undefined && !validGoalIds.includes(record.goalId)) {
      return null;
    }

    return record.goalId;
  } catch {
    return null;
  }
}

/**
 * 오늘(프로필 시간대 기준) 선택한 트랙 ID를 저장소에 기록한다.
 * goalId가 null이면 저장된 값을 지우며, 저장소 예외는 삼킨다.
 */
export function saveDailyOverride(
  storage: DailyOverrideStorage,
  userId: string,
  nowMs: number,
  goalId: string | null,
  timeZone?: string | null
): void {
  if (!userId) return;
  const key = overrideStorageKey(userId);
  try {
    if (!goalId) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(
      key,
      JSON.stringify({
        date: kstDateKey(nowMs, timeZone),
        goalId,
      })
    );
  } catch {
    // 저장소 접근/쓰기 실패는 무시한다.
  }
}
