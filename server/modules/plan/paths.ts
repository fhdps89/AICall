/** PlanModule 소유 코치 문서 경로(E-06~E-08). Plan 경로는 `defaults.ts`의 `planDocPath`. */
export function planChangesCollectionPath(uid: string): string {
  return `accounts/${uid}/plan_changes`;
}
export function planChangeDocPath(uid: string, changeId: string): string {
  return `${planChangesCollectionPath(uid)}/${changeId}`;
}
export function coachMemoriesCollectionPath(uid: string): string {
  return `accounts/${uid}/coach_memories`;
}
export function coachMemoryDocPath(uid: string, memoryId: string): string {
  return `${coachMemoriesCollectionPath(uid)}/${memoryId}`;
}
export function coachMessagesCollectionPath(uid: string): string {
  return `accounts/${uid}/coach_messages`;
}
export function coachMessageDocPath(uid: string, messageId: string): string {
  return `${coachMessagesCollectionPath(uid)}/${messageId}`;
}
