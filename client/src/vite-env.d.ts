// Vite가 주입하는 환경 변수 중 이 앱이 읽는 것만 선언한다(vite/client 타입 전체를 끌어오지 않는다).
// 값은 저장소에 두지 않는다. 이름 목록은 README 「로컬 로그인 시험」에 있다.
interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
  readonly VITE_FIREBASE_PROJECT_ID?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
