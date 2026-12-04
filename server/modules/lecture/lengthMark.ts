/**
 * 길이 보정 표시(설계서 §8: 대본 길이 보정 뒤 TTS 재합성은 1회만).
 * LectureJob 스키마는 strict이고 여분 필드가 없어 `last_error` 앞머리에 표시를 둔다(인스턴스가 바뀌어도 남는다).
 *  - `LENGTH_CORRECTED`: 이 대본은 이미 길이 보정본이다. 이 대본의 합성이 또 범위 밖이면 더 보정하지 않고 failed.
 *  - `LENGTH_PENDING=<초>`: 길이 보정이 일시 실패로 미뤄졌다. 다시 시작하면 합성 전에 보정부터 한다(수정 전 대본을 다시 합성하지 않는다).
 * 형식: `표시` 또는 `표시;오류코드`, 표시가 없으면 `오류코드`. 실행기의 모든 `last_error` 쓰기는 표시를 보존한다.
 * 대본이 새로 만들어지면(대본 단계 성공·재생성) 표시는 지워진다.
 */

export const LENGTH_CORRECTED = 'LENGTH_CORRECTED';
const PENDING_PREFIX = 'LENGTH_PENDING=';

export type LengthState = { kind: 'none' } | { kind: 'corrected' } | { kind: 'pending'; measuredSec: number };

function splitFlag(lastError: string | null): { flag: string | null; code: string | null } {
  if (lastError === null) return { flag: null, code: null };
  const [head, ...rest] = lastError.split(';');
  if (head === LENGTH_CORRECTED || (head ?? '').startsWith(PENDING_PREFIX)) {
    return { flag: head as string, code: rest.length > 0 ? rest.join(';') : null };
  }
  return { flag: null, code: lastError };
}

export function lengthStateOf(lastError: string | null): LengthState {
  const { flag } = splitFlag(lastError);
  if (flag === LENGTH_CORRECTED) return { kind: 'corrected' };
  if (flag !== null) {
    const sec = Number(flag.slice(PENDING_PREFIX.length));
    return { kind: 'pending', measuredSec: Number.isFinite(sec) ? sec : 0 };
  }
  return { kind: 'none' };
}

/** 표시를 뺀 오류 코드. */
export function errorCodeOf(lastError: string | null): string | null {
  return splitFlag(lastError).code;
}

export function withLengthState(state: LengthState, code: string | null): string | null {
  const flag = state.kind === 'corrected' ? LENGTH_CORRECTED : state.kind === 'pending' ? `${PENDING_PREFIX}${Math.round(state.measuredSec * 10) / 10}` : null;
  if (flag === null) return code;
  return code === null ? flag : `${flag};${code}`;
}
