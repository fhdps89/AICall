import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PushSetupView, type PushSetupViewProps } from '../../../client/src/push/PushSetup.js';
import { PUSH_NOTICE } from '../../../client/src/push/enablePush.js';

const noop = (): void => undefined;
const base: PushSetupViewProps = { guide: 'not_ios', guideOnly: false, state: 'not_subscribed', busy: false, message: null, onEnable: noop, onDisable: noop };
const html = (props: Partial<PushSetupViewProps> = {}): string => renderToStaticMarkup(<PushSetupView {...base} {...props} />);

describe('S6 설정 화면 알림 영역', () => {
  it('기본: 안 켜진 상태 문구와 「알림 켜기」 버튼, 오류 영역은 없다', () => {
    const markup = html();
    expect(markup).toContain('아직 알림을 켜지 않았어요.');
    expect(markup).toContain('알림 켜기');
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain('disabled');
  });

  it('켜는 중에는 버튼이 막히고 「알림 켜는 중…」으로 바뀐다', () => {
    const markup = html({ busy: true });
    expect(markup).toContain('disabled');
    expect(markup).toContain('알림 켜는 중…');
  });

  it('원인 재현: 허용 창이 닫혀 켜지 못했을 때 안내 문구가 role="alert"로 화면에 남는다', () => {
    const markup = html({ message: PUSH_NOTICE.permission_dismissed });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(PUSH_NOTICE.permission_dismissed.slice(0, 20));
    expect(markup).toContain('아직 알림을 켜지 않았어요.');
  });

  it('차단됨·미지원·구독 중 상태 문구와 버튼', () => {
    expect(html({ state: 'denied' })).toContain('알림이 차단돼 있어요');
    expect(html({ state: 'unsupported' })).toContain('이 브라우저에서는 알림을 받을 수 없어요.');
    const on = html({ state: 'subscribed' });
    expect(on).toContain('매일 아침 강의 알림을 받고 있어요.');
    expect(on).toContain('알림 끄기');
  });

  it('온보딩(guideOnly)은 안내만 보이고 버튼은 없다. 아이폰 사파리 탭이면 홈 화면 추가 안내만 보인다', () => {
    const onboarding = html({ guideOnly: true, state: null });
    expect(onboarding).toContain('가입을 마친 뒤 설정 화면');
    expect(onboarding).not.toContain('<button');
    const ios = html({ guide: 'add_to_home_screen' });
    expect(ios).toContain('홈 화면에 추가');
    expect(ios).not.toContain('<button');
  });
});
