// Firebase SDK를 가져오지 않는 설정 점검. Login 화면이 SDK(별도 청크)를 불러오기 전에 쓸 수 있다.
const NAMES = {
  apiKey: 'VITE_FIREBASE_API_KEY',
  authDomain: 'VITE_FIREBASE_AUTH_DOMAIN',
  projectId: 'VITE_FIREBASE_PROJECT_ID',
  appId: 'VITE_FIREBASE_APP_ID',
} as const;

/** 설정이 비어 있으면 빠진 환경 변수 이름만 알려 준다(값은 다루지 않는다). */
export function firebaseConfigProblem(): string | null {
  const env = import.meta.env;
  const values: Record<keyof typeof NAMES, string | undefined> = {
    apiKey: env.VITE_FIREBASE_API_KEY,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: env.VITE_FIREBASE_PROJECT_ID,
    appId: env.VITE_FIREBASE_APP_ID,
  };
  const missing = (Object.keys(NAMES) as Array<keyof typeof NAMES>)
    .filter((key) => !values[key])
    .map((key) => NAMES[key]);
  return missing.length > 0 ? `Firebase 웹 설정이 없습니다. 빌드 환경에 ${missing.join(', ')}를 넣어 주세요(README 참고).` : null;
}
