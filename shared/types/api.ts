import type { KstDate } from './common.js';
import type { CoachMemory, PlanChange } from './entities.js';

export interface MetricsResponse {
  from: KstDate;
  to: KstDate;
  rows: Array<{ metric: string; value: number | null; numerator: number; denominator: number }>;
}

export interface CoachState {
  open_cards: PlanChange[];
  memories: CoachMemory[];
  banner: { kind: 'none' | 'list_completed' | 'pending_card'; text_ko: string };
}

export interface InternalStatus {
  date: KstDate;
  maintenance: boolean;
  last_internal_run_at: string | null;
  lectures: { targets: number; pending: number; generating: number; ready: number; failed: number; playable: number };
  preflight: { ok: number; fail: number };
  deliveries: { delivered: number; skipped_no_subscription: number; not_delivered: number; not_playable: number };
  reviews: { unreviewed: number; stuck_live: number };
}
