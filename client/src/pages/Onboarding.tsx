import { useRef, useState } from 'react';
import { CONSENT_VERSION, RECORDING_CONSENT_TEXT } from '../../../shared/consent';
import type { HomeResponse } from '../../../shared/types/api';
import type { CurriculumId } from '../../../shared/types/common';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';
import { PushSetup } from '../push/PushSetup';

export const CURRICULUM_LABELS: Record<CurriculumId, string> = {
  us_travel: '미국 여행',
  opic: 'OPIC',
};

export function Onboarding() {
  const [curriculum, setCurriculum] = useState<CurriculumId>('us_travel');
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // 가입(POST /api/account)이 끝났는지. 동의 호출만 실패했을 때 다시 눌러도 가입을 되풀이하지 않고 동의만 다시 보낸다.
  const accountReady = useRef(false);

  async function onSubmit(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      let consentNeeded = agree;
      if (!accountReady.current) {
        try {
          await api('/api/account', { method: 'POST', body: { curriculum } });
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.code === 'ALREADY_EXISTS')) {
            throw error;
          }
          // 이미 가입된 계정(예: 이전 시도에서 가입만 됨). 동의 여부는 서버에서 확인하고, 이미 동의했다면 다시 보내지 않는다.
          if (agree) {
            consentNeeded = (await api<HomeResponse>('/api/home')).consent_required;
          }
        }
        accountReady.current = true;
      }
      if (consentNeeded) {
        await api('/api/account/consent', { method: 'POST', body: { consent_version: CONSENT_VERSION } });
      }
      navigate('/');
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        navigate('/login');
        return;
      }
      if (accountReady.current) {
        setMessage('가입은 끝났지만 녹음 동의를 저장하지 못했어요. 시작하기를 다시 눌러 주세요.');
      } else {
        setMessage(error instanceof ApiRequestError ? error.messageKo : '가입하지 못했습니다. 다시 시도해 주세요.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>시작하기</h1>
      <fieldset>
        <legend>어떤 수업으로 시작할까요? (나중에 설정에서 바꿀 수 있어요)</legend>
        {(Object.keys(CURRICULUM_LABELS) as CurriculumId[]).map((id) => (
          <label key={id} style={{ display: 'block' }}>
            <input type="radio" name="curriculum" checked={curriculum === id} onChange={() => setCurriculum(id)} />
            {CURRICULUM_LABELS[id]}
          </label>
        ))}
      </fieldset>
      <h2>녹음 동의</h2>
      <p>{RECORDING_CONSENT_TEXT}</p>
      <label style={{ display: 'block' }}>
        <input type="checkbox" checked={agree} onChange={(event) => setAgree(event.target.checked)} />
        위 내용에 동의합니다
      </label>
      <button type="button" disabled={busy} onClick={() => void onSubmit()}>
        {busy ? '처리 중…' : '시작하기'}
      </button>
      {message !== null && <p role="alert">{message}</p>}
      {/* S5-1: 웹 푸시 안내(아이폰은 iOS 16.4 이상 + 홈 화면에 추가). 켜기는 가입 뒤 설정에서 한다. */}
      <PushSetup guideOnly />
    </main>
  );
}
