import { CallScreen } from './call/CallScreen';
import { usePath } from './lib/router';
import { AskedPhrases } from './pages/AskedPhrases';
import { CallDetail } from './pages/CallDetail';
import { Coach } from './pages/Coach';
import { Home } from './pages/Home';
import { Lecture } from './pages/Lecture';
import { Login } from './pages/Login';
import { Metrics } from './pages/Metrics';
import { Mistakes } from './pages/Mistakes';
import { Onboarding } from './pages/Onboarding';
import { Settings } from './pages/Settings';

// 클라이언트 경로(§3.3): /, /onboarding, /settings, /call(S2-2), /login(로그인 화면), /mistakes·/asked-phrases·/calls/:id(S3-2), /metrics(S3-3, 관리자), /lecture/:date(S4-3), /coach(S5b-1 코치).
export function App() {
  const path = usePath();
  const callMatch = /^\/calls\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(path);
  if (callMatch?.[1]) {
    return <CallDetail callId={callMatch[1]} />;
  }
  const lectureMatch = /^\/lecture\/(\d{4}-\d{2}-\d{2})$/.exec(path);
  if (lectureMatch?.[1]) {
    return <Lecture key={lectureMatch[1]} date={lectureMatch[1]} />;
  }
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
    case '/mistakes':
      return <Mistakes />;
    case '/asked-phrases':
      return <AskedPhrases />;
    case '/coach':
      return <Coach />;
    case '/metrics':
      return <Metrics />;
    default:
      return (
        <main>
          <h1>원콜 V2</h1>
          <p>아직 준비 중인 화면입니다.</p>
        </main>
      );
  }
}
