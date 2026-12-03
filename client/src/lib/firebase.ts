import { initializeApp, type FirebaseOptions } from 'firebase/app';
import { GoogleAuthProvider, getAuth, signInWithPopup, signOut } from 'firebase/auth';

// Firebase Auth SDK는 Google 로그인 전용이다. Firestore SDK는 쓰지 않는다(클라이언트 직접 읽기·쓰기 금지).
// 이 모듈은 Login 화면에서만 동적 import로 불러온다(Home 번들에 SDK가 들어가지 않게). 설정 점검은 firebaseConfig.ts.

/** Google 팝업 로그인 뒤 Firebase ID 토큰을 돌려준다. 서버 세션을 받은 다음에는 Firebase 쪽 로그인 상태를 바로 지운다. */
export async function signInWithGoogleForIdToken(): Promise<{ idToken: string; finish: () => Promise<void> }> {
  const env = import.meta.env;
  const options: FirebaseOptions = {
    apiKey: env.VITE_FIREBASE_API_KEY ?? '',
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN ?? '',
    projectId: env.VITE_FIREBASE_PROJECT_ID ?? '',
    appId: env.VITE_FIREBASE_APP_ID ?? '',
  };
  const auth = getAuth(initializeApp(options));
  const credential = await signInWithPopup(auth, new GoogleAuthProvider());
  const idToken = await credential.user.getIdToken();
  return { idToken, finish: () => signOut(auth) };
}
