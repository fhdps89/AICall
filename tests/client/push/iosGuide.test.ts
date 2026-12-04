import { describe, expect, it } from 'vitest';
import { base64UrlToBytes, iosPushGuide, isIosDevice, parseIosVersion, supportsIosWebPush } from '../../../client/src/push/iosGuide.js';

const IPHONE_17 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const IPHONE_16_3 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.3 Mobile/15E148 Safari/604.1';
const IPHONE_16_4 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

describe('S5-1 아이폰 웹 푸시 안내(iOS 16.4 이상·홈 화면 추가)', () => {
  it('iOS 16.4 미만은 업데이트, 16.4 이상 사파리 탭은 홈 화면 추가, 홈 화면 앱은 준비됨', () => {
    expect(iosPushGuide({ userAgent: IPHONE_16_3, standalone: true })).toBe('update_ios');
    expect(iosPushGuide({ userAgent: IPHONE_16_4, standalone: false })).toBe('add_to_home_screen');
    expect(iosPushGuide({ userAgent: IPHONE_17, standalone: false })).toBe('add_to_home_screen');
    expect(iosPushGuide({ userAgent: IPHONE_17, standalone: true })).toBe('ready');
  });

  it('아이폰이 아니면 안내하지 않는다. 데스크톱 UA의 iPad는 터치 지점 수로 가린다', () => {
    expect(iosPushGuide({ userAgent: ANDROID, standalone: false })).toBe('not_ios');
    expect(isIosDevice(IPAD_DESKTOP_UA, 0)).toBe(false);
    expect(isIosDevice(IPAD_DESKTOP_UA, 5)).toBe(true);
    expect(iosPushGuide({ userAgent: IPAD_DESKTOP_UA, maxTouchPoints: 5, standalone: false })).toBe('add_to_home_screen');
  });

  it('버전 읽기와 16.4 경계', () => {
    expect(parseIosVersion(IPHONE_17)).toEqual({ major: 17, minor: 2 });
    expect(parseIosVersion(IPAD_DESKTOP_UA)).toEqual({ major: 17, minor: 1 });
    expect(parseIosVersion('no version here')).toBeNull();
    expect(supportsIosWebPush({ major: 16, minor: 3 })).toBe(false);
    expect(supportsIosWebPush({ major: 16, minor: 4 })).toBe(true);
    expect(supportsIosWebPush({ major: 18, minor: 0 })).toBe(true);
    expect(supportsIosWebPush(null)).toBe(false);
  });

  it('VAPID 공개 키(base64url)를 바이트로 바꾼다', () => {
    expect(Array.from(base64UrlToBytes('AQID_-8'))).toEqual([1, 2, 3, 255, 239]);
  });
});
