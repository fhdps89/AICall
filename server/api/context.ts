import type { Request, Response } from 'express';
import type { VerifiedIdentity } from '../adapters/auth.js';
import { MeteredDb, RequestMeter, type Db } from '../lib/firestore.js';
import { accountNotFound } from '../modules/account/errors.js';
import type { Account } from '../../shared/types/entities.js';
import { unauthorized } from './errors.js';

export interface SessionLocals {
  session?: VerifiedIdentity;
  /** 세션 미들웨어 뒤 계정 로더가 채운다. 계정이 아직 없으면 null. */
  account?: Account | null;
}

/** 이 요청의 계측 Db. meter 미들웨어가 없으면 원본 Db를 그대로 쓴다. */
export function requestDb(res: Response, db: Db): Db {
  const meter: unknown = res.locals.meter;
  return meter instanceof RequestMeter ? new MeteredDb(db, meter) : db;
}

export function sessionOf(res: Response): VerifiedIdentity {
  const session = (res.locals as SessionLocals).session;
  if (!session) {
    throw unauthorized();
  }
  return session;
}

/** 가입된 계정이 필요한 라우트용. 없으면 NOT_FOUND(404). */
export function accountOf(res: Response): Account {
  const account = (res.locals as SessionLocals).account;
  if (!account) {
    throw accountNotFound();
  }
  return account;
}

/** `Cookie` 헤더를 이름→값으로 푼다(첫 값 우선, 잘못된 퍼센트 인코딩은 원문 그대로). */
export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (name.length === 0 || cookies.has(name)) {
      continue;
    }
    try {
      cookies.set(name, decodeURIComponent(raw));
    } catch {
      cookies.set(name, raw);
    }
  }
  return cookies;
}

export function cookieOf(req: Request, name: string): string | undefined {
  return parseCookies(req.headers.cookie).get(name);
}

/** 같은 이름의 쿠키가 `Cookie` 헤더에 몇 번 실렸는지. 2 이상이면 어느 값이 진짜인지 알 수 없다(덮어쓰기 시도). */
export function cookieCount(req: Request, name: string): number {
  const header = req.headers.cookie;
  if (!header) {
    return 0;
  }
  let total = 0;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      total += 1;
    }
  }
  return total;
}
