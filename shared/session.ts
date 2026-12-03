/**
 * 쿠키 이름의 `__Host-` 접두사: 브라우저가 Secure + Path=/ + Domain 없음인 쿠키만 받아 준다.
 * 배포 주소(ai.studio 아래)의 형제 서브도메인 앱이 Domain 쿠키로 같은 이름을 덮어쓰거나 끼워 넣지 못하게 한다(CSRF 강화).
 * 로컬 http://localhost 시험은 Chrome·Firefox만 Secure 쿠키를 받는다(Safari는 안 받음).
 */
export const SESSION_COOKIE_NAME = '__Host-onecall_session';
export const CSRF_COOKIE_NAME = '__Host-csrf_token';
