import { useEffect, useState } from 'react';
import { ApiRequestError } from '../lib/api';
import { IOS_GUIDE_TEXT } from './iosGuide';
import { currentIosGuide, disablePush, enablePush, pushState, type PushState } from './subscribe';

const STATE_TEXT: Record<PushState, string> = {
  unsupported: '이 브라우저에서는 알림을 받을 수 없어요.',
  denied: '알림이 차단돼 있어요. 브라우저(아이폰은 설정 → 알림 → 원콜)에서 허용해 주세요.',
  subscribed: '매일 아침 강의 알림을 받고 있어요.',
  not_subscribed: '아직 알림을 켜지 않았어요.',
};

/**
 * 웹 푸시 켜기·끄기와 아이폰 안내(iOS 16.4 이상 + 홈 화면에 추가). 온보딩과 설정에서 같이 쓴다.
 * 알림은 강의가 준비된 날 아침(07:00~12:00)에 한 번 온다. 앱 푸시·문자·카카오 알림은 쓰지 않는다.
 * `guideOnly`(온보딩): 가입 전이라 구독 API를 부를 수 없으므로 안내만 보이고, 켜기는 설정 화면에서 한다.
 */
export function PushSetup({ guideOnly = false }: { guideOnly?: boolean }) {
  const guide = currentIosGuide();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (guideOnly) return;
    pushState().then(setState, () => setState('unsupported'));
  }, [guideOnly]);

  async function run(action: () => Promise<PushState>): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      setState(await action());
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '알림 설정을 바꾸지 못했어요. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  const iosBlocked = guide === 'update_ios' || guide === 'add_to_home_screen';
  return (
    <section>
      <h2>강의 알림</h2>
      <p>강의가 준비된 날 아침에 알림을 한 번 보내 드려요.</p>
      {guide !== 'not_ios' && <p>{IOS_GUIDE_TEXT[guide]}</p>}
      {guideOnly && <p>가입을 마친 뒤 설정 화면의 「알림 켜기」로 알림을 켤 수 있어요.</p>}
      {state !== null && !iosBlocked && <p>{STATE_TEXT[state]}</p>}
      {!iosBlocked && state === 'not_subscribed' && (
        <button type="button" disabled={busy} onClick={() => void run(enablePush)}>
          알림 켜기
        </button>
      )}
      {!iosBlocked && state === 'subscribed' && (
        <button type="button" disabled={busy} onClick={() => void run(disablePush)}>
          알림 끄기
        </button>
      )}
      {message !== null && <p role="alert">{message}</p>}
    </section>
  );
}
