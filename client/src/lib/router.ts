import { useEffect, useState } from 'react';

const NAVIGATE_EVENT = 'onecall:navigate';

let navigatedInApp = false;

/** 이 페이지 로드 뒤에 앱 안에서 화면을 한 번이라도 옮겼는지(새로 연 페이지면 false). */
export function hasNavigatedInApp(): boolean {
  return navigatedInApp;
}

/** history.pushState로 화면을 바꾼다(새 의존성 없는 아주 작은 라우터). */
export function navigate(path: string): void {
  if (window.location.pathname !== path) {
    navigatedInApp = true;
    window.history.pushState(null, '', path);
    window.dispatchEvent(new Event(NAVIGATE_EVENT));
  }
}

export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const update = (): void => setPath(window.location.pathname);
    window.addEventListener('popstate', update);
    window.addEventListener(NAVIGATE_EVENT, update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener(NAVIGATE_EVENT, update);
    };
  }, []);
  return path;
}
