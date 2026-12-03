/** ReviewModule 소유 저장 위치(§2.4). 실수 경로는 통화 모듈이 대상 선택 때 읽기만 하려고 같은 함수를 쓴다. */
export { mistakeDocPath, mistakesCollectionPath } from '../call/paths.js';

/** accounts/{uid}/asked_phrases (E-11, ReviewModule 소유). */
export function askedPhrasesCollectionPath(uid: string): string {
  return `accounts/${uid}/asked_phrases`;
}

export function askedPhraseDocPath(uid: string, id: string): string {
  return `${askedPhrasesCollectionPath(uid)}/${id}`;
}
