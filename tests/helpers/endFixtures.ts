import { readdirSync } from 'node:fs';
import { DriveStoreError } from '../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../server/adapters/mock/mockDriveStore.js';
import { CallRecordingSchema, TranscriptSchema } from '../../server/lib/schema/index.js';
import { transcriptDocPath } from '../../server/modules/call/paths.js';
import { recordingDocPath } from '../../server/modules/media/paths.js';
import type { AuthedRequest, TestEnv } from './createTestEnv.js';

/** 시험이 연 HTTP 클라이언트. 시험 파일의 afterEach에서 `closeAll()`로 닫는다. */
const clients: AuthedRequest[] = [];
export async function closeAll(): Promise<void> {
  await Promise.all(clients.splice(0).map((client) => client.close()));
}

export async function clientFor(env: TestEnv, uid: string): Promise<AuthedRequest> {
  const client = await env.authedRequest(uid);
  clients.push(client);
  return client;
}

export async function endCall(env: TestEnv, uid: string, callId: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await clientFor(env, uid);
  const response = await client.post(`/api/calls/${callId}/end`, { reason: 'user_hangup' });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function job(env: TestEnv, name: 'reviews' | 'media'): Promise<Record<string, unknown>> {
  const client = await env.anonymousRequest();
  clients.push(client);
  const response = await client.post(`/internal/jobs/${name}/run`, {}, { headers: { 'X-Internal-Secret': env.internalSecret } });
  return (await response.json()) as Record<string, unknown>;
}
export const runReviewsJob = (env: TestEnv): Promise<Record<string, unknown>> => job(env, 'reviews');
export const runMediaJob = (env: TestEnv): Promise<Record<string, unknown>> => job(env, 'media');

export function recordingOf(env: TestEnv, uid: string, callId: string) {
  const data = env.store.peek(recordingDocPath(uid, callId));
  return data ? CallRecordingSchema.parse(data) : null;
}
export function transcriptOf(env: TestEnv, uid: string, callId: string) {
  const data = env.store.peek(transcriptDocPath(uid, callId));
  return data ? TranscriptSchema.parse(data) : null;
}
export const bufferExists = (env: TestEnv, callId: string): boolean => readdirSync(env.audio.baseDir).includes(callId);

/** `failing`이 true인 동안 업로드가 항상 실패하는 모의 드라이브. */
export class FlakyDrive extends MockDriveStore {
  failing = true;
  uploads = 0;
  async uploadResumable(...args: Parameters<MockDriveStore['uploadResumable']>): ReturnType<MockDriveStore['uploadResumable']> {
    this.uploads += 1;
    if (this.failing) throw new DriveStoreError('api_error', 500, 'mock upload failure');
    return super.uploadResumable(...args);
  }
}
