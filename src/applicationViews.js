// 기업이 지원서를 확인했어요(개선-022)
// 기업이 지원자 목록(공고별 지원자 관리·전체 지원자)을 처음 열면 그 지원서에 확인 시각(viewed_at)을 남기고,
// 프리랜서에게 "기업이 지원서를 확인했어요" 알림·푸시를 지원서마다 한 번만 보냅니다.
// - 확인 시각은 처음 한 번만 기록합니다(viewed_at IS NULL 조건으로 중복 알림 방지).
// - 이미 합격·불합격 처리된 지원서는 결과 알림이 따로 가므로 기록만 하고 알림은 보내지 않습니다.
// - 서로 차단한 관계면 기록만 하고 알림은 보내지 않습니다.
const { run, all } = require('./db');
const { addNotification, pushTo } = require('./notify');
const { isBlockedBetween } = require('./blocks');

// rows: [{ application_id, freelancer_id, status, viewed_at, job_id, job_title }]
// 반환: 이번에 처음 확인한 지원서 id 목록(화면에서 'NEW' 표시용)
async function markApplicationsViewed(companyId, rows) {
  const firstViewed = [];
  const now = new Date().toISOString();
  for (const r of rows) {
    if (r.viewed_at) continue;
    const upd = await run('UPDATE applications SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL', [now, r.application_id]);
    if (!upd || !upd.changes) continue;
    firstViewed.push(r.application_id);
    if (r.status !== 'submitted') continue;
    try {
      if (await isBlockedBetween(companyId, r.freelancer_id)) continue;
    } catch (e) { continue; }
    const body = `"${r.job_title}" 공고 지원서를 기업이 확인했어요. 결과가 나오면 바로 알려 드릴게요.`;
    await addNotification(r.freelancer_id, { tag: '지원확인', title: '기업이 지원서를 확인했어요', body, link: 'myApplications' });
    pushTo(r.freelancer_id, { kind: 'app_viewed', title: '👀 기업이 지원서를 확인했어요', body, tag: `app-viewed-${r.job_id}`, link: 'myApplications' });
  }
  return firstViewed;
}

// 이 기업의 지원서 확인 현황(개선-024)
// 프리랜서가 공고 상세에서 '이 기업은 지원서를 얼마나 확인하는지'를 미리 알 수 있게 합니다.
// - 확인 시각은 개선-022 배포(2026-12-09 07:35 KST)부터 기록되므로 그 뒤 지원서만 셉니다.
// - 최근 90일 지원서 중, 지원 후 3일이 지났거나 이미 확인된 지원서만 셈에 넣습니다
//   (막 들어온 지원서를 '미확인'으로 세면 기업에 불리하므로).
// - 합격·불합격 처리된 지원서는 확인한 것으로 봅니다(지원자 목록을 열지 않고 처리할 수 없지만 보험으로).
// - 셈에 들어간 지원서가 3건 미만이면 표시하지 않습니다(null). 개별 지원자 정보는 내려주지 않습니다.
const VIEW_TRACKING_SINCE = Date.parse('2026-12-08T22:36:00Z');
const STATS_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const PENDING_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
const STATS_MIN_COUNT = 3;

// SQLite('YYYY-MM-DD HH:MM:SS', UTC)와 PostgreSQL(Date 또는 ISO 문자열) 시각을 함께 읽습니다.
function toMs(v) {
  if (!v) return NaN;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
}

function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

async function companyResponseStats(companyId, nowMs = Date.now()) {
  const rows = await all(
    `SELECT a.created_at, a.viewed_at, a.status
     FROM applications a JOIN jobs j ON j.id = a.job_id
     WHERE j.company_id = ?`,
    [companyId]
  );
  const from = Math.max(nowMs - STATS_WINDOW_MS, VIEW_TRACKING_SINCE);
  let counted = 0, checked = 0;
  const waitDays = [];
  for (const r of rows) {
    const created = toMs(r.created_at);
    if (!Number.isFinite(created) || created < from || created > nowMs) continue;
    const viewed = toMs(r.viewed_at);
    const isChecked = Number.isFinite(viewed) || r.status !== 'submitted';
    if (!isChecked && nowMs - created < PENDING_GRACE_MS) continue;
    counted += 1;
    if (isChecked) checked += 1;
    if (Number.isFinite(viewed)) waitDays.push(Math.max(0, viewed - created) / 86400000);
  }
  if (counted < STATS_MIN_COUNT) return null;
  return {
    total: counted,
    checked,
    rate: Math.round((checked / counted) * 100),
    // 확인까지 걸린 날(중앙값, 소수 첫째 자리). 확인 시각이 하나도 없으면 null
    medianDays: waitDays.length ? Math.round(median(waitDays) * 10) / 10 : null,
  };
}

module.exports = { markApplicationsViewed, companyResponseStats };
