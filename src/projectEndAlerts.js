const { all, run } = require('./db');
const { addNotification, pushTo } = require('./notify');

// 개선-009: 진행 중인 프로젝트가 끝나기 2주 전에 기업에게 '기간 연장·후속 인력'을 미리 준비하라고 한 번 알려 줍니다.
// 프로젝트 기간(period)은 공고의 자유 입력이라, 계약 체결 때 읽을 수 있는 형식이면 종료 예정일을 자동으로 채우고
// (예: "6개월", "12주", "2026.12 ~ 2027.05"), 못 읽으면 비워 두고 기업이 프로젝트 관리 화면에서 직접 정합니다.

const ALERT_DAYS = 14;

// 한국 시간 기준 오늘 날짜(YYYY-MM-DD). 서버(Render)는 UTC라 9시간을 더해 날짜를 맞춥니다.
function todayKst() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

// 'YYYY-MM-DD'가 실제 달력 날짜인지 확인합니다(2/30 같은 날짜는 거절).
function isValidYmd(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && ymd(d) === v;
}

// 기간 문구 + 시작 시각으로 종료 예정일을 추정합니다. 못 읽으면 null.
function estimateEndDate(period, startedAt) {
  const text = String(period || '').trim();
  if (!text) return null;
  const startStr = String(startedAt || '').slice(0, 10);
  const start = isValidYmd(startStr) ? new Date(startStr + 'T00:00:00Z') : null;

  // ① 날짜 범위: "2026.12 ~ 2027.05", "2026-12-01~2027-03-31", "2027년 3월까지" → 마지막 날짜(일이 없으면 그 달 말일)
  const dates = [...text.matchAll(/(20\d{2})\s*[.\-/년]\s*(\d{1,2})(?:\s*[.\-/월]\s*(\d{1,2}))?/g)];
  if (dates.length >= 2 || (dates.length === 1 && /까지|종료|~/.test(text))) {
    const m = dates[dates.length - 1];
    const y = Number(m[1]), mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) {
      const end = m[3]
        ? new Date(Date.UTC(y, mo - 1, Number(m[3])))
        : new Date(Date.UTC(y, mo, 0)); // 그 달의 말일
      if (!Number.isNaN(end.getTime()) && (!start || end >= start)) return ymd(end);
    }
    return null;
  }
  if (!start) return null;
  // ② "6개월", "6 개월", "1년" / ③ "12주"
  const mon = text.match(/(\d{1,2})\s*개월/);
  const yr = text.match(/(\d)\s*년(?!\s*\d)/);
  const wk = text.match(/(\d{1,2})\s*주/);
  const months = mon ? Number(mon[1]) : (yr ? Number(yr[1]) * 12 : 0);
  if (months > 0 && months <= 36) {
    // 시작일 + N개월 - 1일. 도착한 달에 같은 날이 없으면(예: 11/30 + 3개월) 그 달 말일로 맞춥니다.
    const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months + 1, 0)).getUTCDate();
    const day = start.getUTCDate();
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, Math.min(day, lastDay)));
    if (day <= lastDay) end.setUTCDate(end.getUTCDate() - 1);
    return ymd(end);
  }
  if (wk && Number(wk[1]) > 0 && Number(wk[1]) <= 104) {
    const end = new Date(start.getTime() + (Number(wk[1]) * 7 - 1) * 86400000);
    return ymd(end);
  }
  return null;
}

// 진행 중(계약 체결 후, 완료 요청 전) 프로젝트 중 종료 예정일이 오늘~14일 뒤이고 아직 알리지 않은 건을 기업에게 알립니다.
// 한 프로젝트에 한 번만 보내고(end_alert_at 기록), 기업이 종료 예정일을 바꾸면 다시 보낼 수 있게 비웁니다.
async function checkProjectEndAlerts() {
  const today = todayKst();
  const until = ymd(new Date(new Date(today + 'T00:00:00Z').getTime() + ALERT_DAYS * 86400000));
  const rows = await all(
    `SELECT id, company_id, title, end_date FROM projects
     WHERE status = '진행중' AND stage = 2 AND end_alert_at IS NULL
       AND end_date IS NOT NULL AND end_date >= ? AND end_date <= ?`,
    [today, until]
  );
  for (const p of rows) {
    const days = Math.round((new Date(p.end_date + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
    const [, mm, dd] = p.end_date.split('-').map(Number);
    const when = days === 0 ? '오늘' : `${mm}/${dd}(D-${days})`;
    const body = `"${p.title}" 프로젝트가 ${when} 끝날 예정이에요. 기간 연장이 필요하면 프리랜서와 미리 협의하고, 후속 인력이 필요하면 새 공고를 올려 보세요.`;
    await run('UPDATE projects SET end_alert_at = ? WHERE id = ?', [new Date().toISOString().slice(0, 19).replace('T', ' '), p.id]);
    await addNotification(p.company_id, { tag: '종료예정', title: '프로젝트 종료가 다가와요', body, link: 'projects' });
    pushTo(p.company_id, { kind: 'result', title: '📅 프로젝트 종료 2주 전', body, tag: `project-end-${p.id}`, link: 'projects' });
  }
  return rows.length;
}

module.exports = { estimateEndDate, checkProjectEndAlerts, isValidYmd, todayKst, ALERT_DAYS };
