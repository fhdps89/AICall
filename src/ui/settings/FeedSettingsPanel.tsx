import React, { useEffect, useState } from "react";
import { friendlyError } from "../common/friendlyError";
import { Copy, RefreshCw, Rss, Loader2 } from "lucide-react";
import { ensureFeedSecret, syncFeedNow, rotateFeedSecret, feedUrls, grokBotInstruction } from "../../services/feed/feedService";
import { useDevMode } from "../../data/devMode";

/** B-8 settings: feed URL, Grok Bot instruction, rotate secret */
export const FeedSettingsPanel: React.FC<{ userId?: string }> = ({ userId }) => {
  const devMode = useDevMode();
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // DL-14: the address comes from the profile right away (a new one is created there if missing); the server sync
  // runs behind it. A failed sync only adds a note, the address stays usable.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    ensureFeedSecret(userId)
      .then((s) => {
        if (cancelled) return;
        setSecret(s);
        syncFeedNow(userId).catch((e) => {
          if (!cancelled) setMsg(`서버에 최신 상태를 알리지 못했어요. 주소는 그대로 쓸 수 있어요. (${friendlyError(e)})`);
        });
      })
      .catch((e) => {
        if (!cancelled) setMsg(`알림 주소 준비 실패: ${friendlyError(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setMsg("복사했어요.");
    } catch {
      setMsg("복사 실패: 직접 선택해서 복사해 주세요.");
    }
  };

  const rotate = async () => {
    if (!userId || !confirm("비밀키를 새로 바꾸면 기존 알림 주소는 바로 막혀요. 알림 봇에 새 주소를 다시 알려 줘야 해요. 계속할까요?")) return;
    setBusy(true);
    try {
      setSecret(await rotateFeedSecret(userId));
      setMsg("새 비밀키로 바꿨어요.");
    } catch (e: any) {
      setMsg(`변경 실패: ${friendlyError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!userId) return <div className="text-xs text-slate-400">로그인 후 사용할 수 있어요.</div>;
  if (!secret) return <div className="text-xs text-slate-400 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />알림 주소 준비 중… {msg}</div>;
  const urls = feedUrls(secret);
  const instruction = grokBotInstruction(urls.page);
  const box = "w-full bg-[#121824] border border-slate-700 rounded-lg px-3 py-2 text-[11px] text-slate-200 font-mono break-all";
  return (
    <div className="space-y-4">
      <div className="p-3 rounded-lg bg-sky-500/5 border border-sky-500/20 text-xs text-sky-300 flex gap-2">
        <Rss className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p>알림 봇에 아래 주소와 말을 알려 주면, 매일 아침 강의가 준비됐는지 대신 확인해서 텔레그램으로 알려 줘요.</p>
          <p>이 주소는 로그인 없이 열려요. 비밀키가 곧 열쇠이니 알림 봇 외에는 공유하지 마세요. 주소가 열렸을 때 오늘 강의가 없고 새 실수·복습 대상이 있으면 그 자리에서 강의 생성을 시작해요.</p>
        </div>
      </div>
      {[["강의 확인 페이지", urls.page], ...(devMode ? [["JSON", urls.json]] : []), ["알림 봇에 줄 말", instruction]].map(([label, val]) => (
        <div key={label}>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs font-semibold text-slate-300">{label}</span>
            <button onClick={() => copy(val)} className="text-[11px] text-sky-300 flex items-center gap-1 cursor-pointer">
              <Copy className="w-3 h-3" /> 복사
            </button>
          </div>
          <div className={box}>{val}</div>
        </div>
      ))}
      <button
        onClick={rotate}
        disabled={busy}
        className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
      >
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} 비밀키 새로 바꾸기
      </button>
      {msg && <div className="text-[11px] text-slate-400">{msg}</div>}
    </div>
  );
};
