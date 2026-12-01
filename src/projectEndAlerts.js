const { all, get, run } = require('./db');
const { addNotification, pushTo } = require('./notify');
const { recommendJobsForProfile } = require('./recommend');
const { blockedIdSet } = require('./blocks');

// 개선-009: 진행 중인 프로젝트가 끝나기 2주 전에 기업에게 '기간 연장·후속 인력'을 미리 준비하라고 한 번 알려 줍니다.
// 프로젝트 기간(period)은 공고의 자유 입력이라, 계약 체결 때 읽을 수 있는 형식이면 종료 예정일을 자동으로 채우고
// (예: "6개월", "12주", "2026.12 ~ 2027.05"), 못 읽으면 비워 두고 기업이 프로젝트 관리 화면에서 직접 정합니다.

const ALERT_DAYS = 14;
const NEXT_RECO_DAYS = 30; // 개선-010: 프리랜서에게 다음 프로젝트를 추천하는 시점(종료 30일 전)
const NEXT_RECO_LIMIT = 3;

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

function addDaysYmd(v, n) {
  return ymd(new Date(new Date(v + 'T00:00:00Z').getTime() + n * 86400000));
}

function endWhen(endDate, today) {
  const days = Math.round((new Date(endDate + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
  const [, mm, dd] = endDate.split('-').map(Number);
  return days === 0 ? '오늘' : `${mm}/${dd}(D-${days})`;
}

// 개선-010: 종료 예정일이 오늘~30일 뒤인 진행 중 프로젝트의 프리랜서에게, 끝난 다음 날부터 투입할 수 있는
// 맞춤 공고를 한 번 추천합니다(next_reco_alert_at 기록, 기업이 종료 예정일을 바꾸면 다시 보낼 수 있게 비움).
// - 추천 점수는 기존 규칙(src/recommend.js) 그대로이고, 투입 시기만 '종료 다음 날'(프로필 투입 가능일이 더 늦으면 그 날) 기준으로 봅니다.
//   프로필의 투입 가능일은 바꾸지 않습니다.
// - 새 공고 알림을 끈 프리랜서(job_alerts = 0)에게는 보내지 않고, 차단 관계 기업의 공고는 빼고, 이미 지원한 공고도 뺍니다.
// - 맞는 공고가 없으면 투입 가능일을 적어 두면 새 공고 알림을 받을 수 있다고 안내합니다.
async function checkNextProjectRecoAlerts() {
  const today = todayKst();
  const until = addDaysYmd(today, NEXT_RECO_DAYS);
  const rows = await all(
    `SELECT id, freelancer_id, title, end_date FROM projects
     WHERE status = '진행중' AND stage = 2 AND next_reco_alert_at IS NULL
       AND end_date IS NOT NULL AND end_date >= ? AND end_date <= ?`,
    [today, until]
  );
  let sent = 0;
  for (const p of rows) {
    await run('UPDATE projects SET next_reco_alert_at = ? WHERE id = ?', [new Date().toISOString().slice(0, 19).replace('T', ' '), p.id]);
    const prof = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [p.freelancer_id]);
    if (!prof || Number(prof.job_alerts ?? 1) === 0) continue;

    const nextStart = addDaysYmd(p.end_date, 1);
    const ownAvail = /^\d{4}-\d{2}-\d{2}$/.test(String(prof.available_from || '')) ? prof.available_from : '';
    const availFrom = ownAvail && ownAvail > nextStart ? ownAvail : nextStart;
    let jobs = [];
    try {
      const profile = {
        ...prof,
        available_from: availFrom,
        stack: JSON.parse(prof.stack_json || '[]'),
        certs: JSON.parse(prof.certs_json || '[]'),
      };
      jobs = await recommendJobsForProfile(profile, NEXT_RECO_LIMIT, await blockedIdSet(p.freelancer_id));
    } catch (e) {
      jobs = [];
    }

    const [, am, ad] = availFrom.split('-').map(Number);
    const head = `"${p.title}" 프로젝트가 ${endWhen(p.end_date, today)} 끝날 예정이에요.`;
    let title, body, link;
    if (jobs.length > 0) {
      const top = jobs[0];
      const more = jobs.length > 1 ? ` 외 ${jobs.length - 1}건` : '';
      title = '다음 프로젝트를 미리 찾아보세요';
      body = `${head} ${am}/${ad}부터 투입할 수 있는 맞춤 공고: ${top.title}(${top.org})${more}.`;
      link = jobs.length === 1 ? `jobDetail:${top.id}` : 'home';
    } else {
      title = '다음 프로젝트 준비하기';
      body = `${head} 프로필 투입 가능일을 ${am}/${ad}로 적어 두면 맞는 새 공고가 올라올 때 바로 알려 드려요.`;
      link = 'profileEdit';
    }
    await addNotification(p.freelancer_id, { tag: '다음 프로젝트', title, body, link });
    pushTo(p.freelancer_id, { kind: 'job', title: `🔎 ${title}`, body: body.slice(0, 100), tag: `next-reco-${p.id}`, link });
    sent += 1;
  }
  return sent;
}

module.exports = { estimateEndDate, checkProjectEndAlerts, checkNextProjectRecoAlerts, isValidYmd, todayKst, ALERT_DAYS, NEXT_RECO_DAYS };
