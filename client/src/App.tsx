import { CallScreen } from './call/CallScreen';
import { usePath } from './lib/router';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { Onboarding } from './pages/Onboarding';
import { Settings } from './pages/Settings';

// 클라이언트 경로(§3.3): /, /onboarding, /settings, /call(S2-2), /login(로그인 화면). /lecture/:date, /mistakes, /coach는 이후 단계.
export function App() {
  const path = usePath();
  switch (path) {
    case '/':
      return <Home />;
    case '/login':
      return <Login />;
    case '/onboarding':
      return <Onboarding />;
    case '/settings':
      return <Settings />;
    case '/call':
      return <CallScreen />;
    default:
      return (
        <main>
          <h1>원콜 V2</h1>
          <p>아직 준비 중인 화면입니다.</p>
        </main>
      );
  }
}
