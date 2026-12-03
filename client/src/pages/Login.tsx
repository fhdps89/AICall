import { useEffect, useState } from 'react';
import type { SessionResponse } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { firebaseConfigProblem } from '../lib/firebaseConfig';
import { navigate } from '../lib/router';

export function Login() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(firebaseConfigProblem());

  // SDK는 Login 화면에서만 내려받는다(홈 번들에 넣지 않는다). 미리 받아 두어 클릭 뒤 바로 팝업을 띄운다.
  useEffect(() => {
    if (firebaseConfigProblem() === null) {
      void import('../lib/firebase').catch(() => undefined);
    }
  }, []);

  async function onLogin(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      // 화면이 열릴 때 미리 내려받아 둔 SDK 청크(아래 useEffect). 클릭 직후 대기가 길어져 팝업이 막히는 일을 피한다.
      const { signInWithGoogleForIdToken } = await import('../lib/firebase');
      const { idToken, finish } = await signInWithGoogleForIdToken();
      try {
        const session = await api<SessionResponse>('/api/session', { method: 'POST', body: { idToken } });
        navigate(session.account_exists ? '/' : '/onboarding');
      } finally {
        await finish();
      }
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '로그인하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>원콜 V2</h1>
      <p>초대받은 구글 계정으로 로그인해 주세요.</p>
      <button type="button" disabled={busy || firebaseConfigProblem() !== null} onClick={() => void onLogin()}>
        {busy ? '로그인 중…' : '구글로 로그인'}
      </button>
      {message !== null && <p role="alert">{message}</p>}
    </main>
  );
}
