import type { z } from 'zod';
import type {
  Account,
  AskedPhrase,
  BetaInvite,
  CallRecording,
  CallSession,
  CoachMemory,
  CoachMessage,
  CustomTopic,
  DailyLecture,
  DriveState,
  LectureJob,
  MediaAudit,
  Mistake,
  MistakeEvent,
  OpsAlert,
  Plan,
  PlanChange,
  Progress,
  PushSubscription,
  QuizItem,
  RetrievalResult,
  SystemState,
  Transcript,
  TranscriptTurn,
  UsageDaily,
} from '../../../shared/types/entities.js';
import type { AccountSchema, BetaInviteSchema, PushSubscriptionSchema } from './account.js';
import type {
  AskedPhraseSchema,
  CallRecordingSchema,
  CallSessionSchema,
  RetrievalResultSchema,
  TranscriptSchema,
  TranscriptTurnSchema,
} from './call.js';
import type { DailyLectureSchema, LectureJobSchema, MediaAuditSchema, QuizItemSchema } from './lecture.js';
import type { MistakeEventSchema, MistakeSchema } from './mistake.js';
import type {
  CoachMemorySchema,
  CoachMessageSchema,
  CustomTopicSchema,
  PlanChangeSchema,
  PlanSchema,
  ProgressSchema,
} from './plan.js';
import type { DriveStateSchema, OpsAlertSchema, SystemStateSchema, UsageDailySchema } from './system.js';

export * from './common.js';
export * from './account.js';
export * from './plan.js';
export * from './call.js';
export * from './mistake.js';
export * from './lecture.js';
export * from './system.js';

// 컴파일 타임 단언: 스키마 출력 타입과 shared/types 타입이 서로 어긋나면 typecheck가 실패한다.
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assignable<A, B> = [A] extends [B] ? true : false;
type Expect<T extends true> = T;
type Out<S extends z.ZodTypeAny> = z.output<S>;

export type SchemaTypeChecks = [
  Expect<Equal<Out<typeof AccountSchema>, Account>>,
  Expect<Equal<Out<typeof BetaInviteSchema>, BetaInvite>>,
  Expect<Equal<Out<typeof PushSubscriptionSchema>, PushSubscription>>,
  Expect<Equal<Out<typeof ProgressSchema>, Progress>>,
  Expect<Equal<Out<typeof CustomTopicSchema>, CustomTopic>>,
  // weekly_pattern이 shared에서 unknown이라 양방향 동일성은 성립하지 않는다. 출력 → 공용 타입 방향만 단언한다.
  Expect<Assignable<Out<typeof PlanSchema>, Plan>>,
  Expect<Equal<Out<typeof PlanChangeSchema>, PlanChange>>,
  Expect<Equal<Out<typeof CoachMemorySchema>, CoachMemory>>,
  Expect<Equal<Out<typeof CoachMessageSchema>, CoachMessage>>,
  Expect<Equal<Out<typeof RetrievalResultSchema>, RetrievalResult>>,
  Expect<Equal<Out<typeof CallSessionSchema>, CallSession>>,
  Expect<Equal<Out<typeof TranscriptTurnSchema>, TranscriptTurn>>,
  Expect<Equal<Out<typeof TranscriptSchema>, Transcript>>,
  Expect<Equal<Out<typeof AskedPhraseSchema>, AskedPhrase>>,
  Expect<Equal<Out<typeof CallRecordingSchema>, CallRecording>>,
  Expect<Equal<Out<typeof MistakeEventSchema>, MistakeEvent>>,
  Expect<Equal<Out<typeof MistakeSchema>, Mistake>>,
  Expect<Equal<Out<typeof QuizItemSchema>, QuizItem>>,
  Expect<Equal<Out<typeof DailyLectureSchema>, DailyLecture>>,
  Expect<Equal<Out<typeof MediaAuditSchema>, MediaAudit>>,
  Expect<Equal<Out<typeof LectureJobSchema>, LectureJob>>,
  Expect<Equal<Out<typeof SystemStateSchema>, SystemState>>,
  Expect<Equal<Out<typeof DriveStateSchema>, DriveState>>,
  Expect<Equal<Out<typeof UsageDailySchema>, UsageDaily>>,
  Expect<Equal<Out<typeof OpsAlertSchema>, OpsAlert>>,
];
