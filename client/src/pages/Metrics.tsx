import { useEffect, useState } from 'react';
import type { MetricsResponse } from '../../../shared/types/api';
import { ApiRequestError, api } from '../lib/api';
import { navigate } from '../lib/router';

type Row = MetricsResponse['rows'][number];

/** 지표 이름 → 화면 이름과 값 형식. 서버가 모르는 이름을 보내면 이름 그대로 숫자로 보여 준다. */
const LABELS: Record<string, { label: string; format: 'percent' | 'seconds' | 'usd' | 'number' }> = {
  correction_rate_stage1: { label: '1차 교정률(서버 졸업 기준)', format: 'percent' },
  same_mistake_recurrence_rate: { label: '같은 실수 재발률(지난 7일)', format: 'percent' },
  d1_retention: { label: 'D1 재방문율', format: 'percent' },
  d7_retention: { label: 'D7 재방문율', format: 'percent' },
  access_rate: { label: '접속률(마지막 날)', format: 'percent' },
  avg_call_sec_qualified: { label: '평균 통화 시간(정상)', format: 'seconds' },
  avg_call_sec_unqualified: { label: '평균 통화 시간(비정상)', format: 'seconds' },
  daily_cost_per_user_usd: { label: '1인 일 평균 비용', format: 'usd' },
  weekly_calls_per_active_user: { label: '주간 통화 수(1인당, 지난 7일)', format: 'number' },
  cost_per_qualified_minute_usd: { label: '분당 원가(정상 통화 분)', format: 'usd' },
};

function formatValue(row: Row): string {
  if (row.value === null) return '—';
  switch (LABELS[row.metric]?.format) {
    case 'percent':
      return `${(row.value * 100).toFixed(1)}%`;
    case 'seconds':
      return `${Math.round(row.value)}초`;
    case 'usd':
      return `$${row.value.toFixed(4)}`;
    default:
      return row.value.toFixed(2);
  }
}

const round = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(4));

/** 지표 화면(/metrics, API-21). 관리자 이메일만 열린다. real 계정 기록만 센다(test 계정은 빠진다). */
export function Metrics() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = (range: { from?: string; to?: string }) => {
    const params = new URLSearchParams();
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
    const query = params.toString();
    setLoading(true);
    setMessage(null);
    api<MetricsResponse>(`/api/metrics${query ? `?${query}` : ''}`).then(
      (response) => {
        setData(response);
        setFrom(response.from);
        setTo(response.to);
        setLoading(false);
      },
      (error: unknown) => {
        setLoading(false);
        if (error instanceof ApiRequestError && error.status === 401) {
          navigate('/login');
        } else if (error instanceof ApiRequestError && error.status === 403) {
          setMessage('지표를 볼 권한이 없습니다.');
        } else {
          setMessage(error instanceof ApiRequestError ? error.messageKo : '지표를 불러오지 못했습니다.');
        }
      },
    );
  };

  useEffect(() => {
    load({});
  }, []);

  return (
    <main>
      <h1>지표</h1>
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈</a>
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          load({ from, to });
        }}
      >
        <label>
          시작 <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        </label>{' '}
        <label>
          끝 <input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
        </label>{' '}
        <button type="submit" disabled={loading}>
          보기
        </button>
      </form>
      {message !== null && <p role="alert">{message}</p>}
      {data === null ? (
        message === null && <p>불러오는 중…</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>지표</th>
              <th>값</th>
              <th>분자 / 분모</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.metric}>
                <td>{LABELS[row.metric]?.label ?? row.metric}</td>
                <td>{formatValue(row)}</td>
                <td>
                  {round(row.numerator)} / {round(row.denominator)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>날짜는 KST, 통화는 시작한 날에 셉니다. 분모가 0이면 「—」로 표시합니다. 아침 강의 열람률은 다음 단계(S5-1)에서 더합니다.</p>
    </main>
  );
}
