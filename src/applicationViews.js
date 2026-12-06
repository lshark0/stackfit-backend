// 기업이 지원서를 확인했어요(개선-022)
// 기업이 지원자 목록(공고별 지원자 관리·전체 지원자)을 처음 열면 그 지원서에 확인 시각(viewed_at)을 남기고,
// 프리랜서에게 "기업이 지원서를 확인했어요" 알림·푸시를 지원서마다 한 번만 보냅니다.
// - 확인 시각은 처음 한 번만 기록합니다(viewed_at IS NULL 조건으로 중복 알림 방지).
// - 이미 합격·불합격 처리된 지원서는 결과 알림이 따로 가므로 기록만 하고 알림은 보내지 않습니다.
// - 서로 차단한 관계면 기록만 하고 알림은 보내지 않습니다.
const { run } = require('./db');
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

module.exports = { markApplicationsViewed };
