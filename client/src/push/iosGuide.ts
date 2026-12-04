/**
 * 아이폰 웹 푸시 안내 판단(S5-1). DOM에 기대지 않는 순수 함수라 시험이 바로 부른다.
 * iOS·iPadOS의 웹 푸시는 16.4 이상이고, 사파리에서 「홈 화면에 추가」한 앱(standalone)으로 열었을 때만 된다.
 */
export interface IosVersion {
  major: number;
  minor: number;
}

export const IOS_WEB_PUSH_MIN: IosVersion = { major: 16, minor: 4 };

/** iPhone·iPod·iPad(iPadOS 13+는 데스크톱 UA라 터치 지점 수로 가린다) 여부. */
export function isIosDevice(userAgent: string, maxTouchPoints = 0): boolean {
  if (/\b(iPhone|iPod|iPad)\b/.test(userAgent)) return true;
  return /\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1;
}

/** UA의 `OS 17_2` 또는 `Version/17.2`에서 iOS 버전을 읽는다. 못 읽으면 null. */
export function parseIosVersion(userAgent: string): IosVersion | null {
  const os = /\bOS (\d+)[_.](\d+)/.exec(userAgent);
  const version = os ?? /\bVersion\/(\d+)\.(\d+)/.exec(userAgent);
  if (!version) return null;
  return { major: Number(version[1]), minor: Number(version[2]) };
}

export function supportsIosWebPush(version: IosVersion | null): boolean {
  if (version === null) return false;
  return version.major > IOS_WEB_PUSH_MIN.major || (version.major === IOS_WEB_PUSH_MIN.major && version.minor >= IOS_WEB_PUSH_MIN.minor);
}

export type IosPushGuide =
  /** 아이폰이 아니다(안내 없음). */
  | 'not_ios'
  /** iOS 16.4 미만: 업데이트가 필요하다. */
  | 'update_ios'
  /** 16.4 이상이지만 사파리 탭에서 열었다: 홈 화면에 추가한 아이콘으로 열어야 한다. */
  | 'add_to_home_screen'
  /** 홈 화면 앱으로 열었다: 알림을 켤 수 있다. */
  | 'ready';

export function iosPushGuide(input: { userAgent: string; maxTouchPoints?: number; standalone: boolean }): IosPushGuide {
  if (!isIosDevice(input.userAgent, input.maxTouchPoints ?? 0)) return 'not_ios';
  if (!supportsIosWebPush(parseIosVersion(input.userAgent))) return 'update_ios';
  return input.standalone ? 'ready' : 'add_to_home_screen';
}

export const IOS_GUIDE_TEXT: Record<Exclude<IosPushGuide, 'not_ios'>, string> = {
  update_ios: '아이폰 알림은 iOS 16.4 이상에서만 받을 수 있어요. 설정 → 일반 → 소프트웨어 업데이트에서 iOS를 올려 주세요.',
  add_to_home_screen:
    '아이폰에서 알림을 받으려면 사파리 아래쪽 공유 버튼(네모에 화살표)을 누르고 「홈 화면에 추가」를 고른 뒤, 홈 화면에 생긴 원콜 아이콘으로 다시 열어 「알림 켜기」를 눌러 주세요.',
  ready: '홈 화면 앱으로 열었어요. 「알림 켜기」를 누르고 알림을 허용해 주세요.',
};

/** VAPID 공개 키(base64url)를 `applicationServerKey`용 바이트로 바꾼다. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
