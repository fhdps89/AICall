import { useEffect, useState } from 'react';
import { ApiRequestError } from '../lib/api';
import { IOS_GUIDE_TEXT, type IosPushGuide } from './iosGuide';
import { currentIosGuide, disablePush, enablePush, pushState, type PushOutcome, type PushState } from './subscribe';

const STATE_TEXT: Record<PushState, string> = {
  unsupported: '이 브라우저에서는 알림을 받을 수 없어요.',
  denied: '알림이 차단돼 있어요. 브라우저(아이폰은 설정 → 알림 → 원콜)에서 허용해 주세요.',
  subscribed: '매일 아침 강의 알림을 받고 있어요.',
  not_subscribed: '아직 알림을 켜지 않았어요.',
};

export interface PushSetupViewProps {
  guide: IosPushGuide;
  guideOnly: boolean;
  state: PushState | null;
  busy: boolean;
  /** 마지막 시도의 안내·오류 문구(없으면 null). 있으면 role="alert"로 보인다. */
  message: string | null;
  onEnable: () => void;
  onDisable: () => void;
}

/** 화면만 그린다(시험이 상태를 넣어 본다). */
export function PushSetupView({ guide, guideOnly, state, busy, message, onEnable, onDisable }: PushSetupViewProps) {
  const iosBlocked = guide === 'update_ios' || guide === 'add_to_home_screen';
  return (
    <section>
      <h2>강의 알림</h2>
      <p>강의가 준비된 날 아침에 알림을 한 번 보내 드려요.</p>
      {guide !== 'not_ios' && <p>{IOS_GUIDE_TEXT[guide]}</p>}
      {guideOnly && <p>가입을 마친 뒤 설정 화면의 「알림 켜기」로 알림을 켤 수 있어요.</p>}
      {state !== null && !iosBlocked && <p>{STATE_TEXT[state]}</p>}
      {!iosBlocked && state === 'not_subscribed' && (
        <button type="button" disabled={busy} onClick={onEnable}>
          {busy ? '알림 켜는 중…' : '알림 켜기'}
        </button>
      )}
      {!iosBlocked && state === 'subscribed' && (
        <button type="button" disabled={busy} onClick={onDisable}>
          알림 끄기
        </button>
      )}
      {message !== null && <p role="alert">{message}</p>}
    </section>
  );
}

/**
 * 웹 푸시 켜기·끄기와 아이폰 안내(iOS 16.4 이상 + 홈 화면에 추가). 온보딩과 설정에서 같이 쓴다.
 * 알림은 강의가 준비된 날 아침(07:00~12:00)에 한 번 온다. 앱 푸시·문자·카카오 알림은 쓰지 않는다.
 * `guideOnly`(온보딩): 가입 전이라 구독 API를 부를 수 없으므로 안내만 보이고, 켜기는 설정 화면에서 한다.
 * 켜기가 끝났는데 켜지지 않았다면(허용 창 닫힘·거부·구독 실패·시간 초과) 항상 이유를 문구로 보여 준다.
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

  async function run(action: () => Promise<PushOutcome>): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const outcome = await action();
      setState(outcome.state);
      setMessage(outcome.notice);
    } catch (error) {
      setMessage(error instanceof ApiRequestError ? error.messageKo : '알림 설정을 바꾸지 못했어요. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <PushSetupView
      guide={guide}
      guideOnly={guideOnly}
      state={state}
      busy={busy}
      message={message}
      onEnable={() => void run(() => enablePush())}
      onDisable={() => void run(async () => ({ state: await disablePush(), notice: null }))}
    />
  );
}
