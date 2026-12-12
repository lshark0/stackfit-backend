// '지금 프로젝트 찾는 중' 표시(개선-021)
// 프리랜서가 켜면 30일 동안 기업 인재풀·추천 카드에 '찾는 중' 배지가 붙고, 기업은 '찾는 중만' 필터로 모아 볼 수 있습니다.
// - 기한(seeking_until, KST 날짜)이 지나면 꺼진 것으로 봅니다(따로 지우지 않아도 됨).
// - 만료 3일 전에 연장 안내를 한 번 보냅니다(seeking_remind_at 기록, 다시 켜거나 연장하면 비움).
// - 김프리에서 계약이 체결되면 자동으로 끕니다(src/routes/projects.js).
// - 추천 점수에는 반영하지 않습니다(표시·필터만).
const { all, run } = require('./db');
const { addNotification, pushTo } = require('./notify');

const SEEKING_DAYS = 30;
const SEEKING_REMIND_DAYS = 3;

function todayKst() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function addDaysYmd(v, n) {
  return new Date(new Date(v + 'T00:00:00Z').getTime() + n * 86400000).toISOString().slice(0, 10);
}

// 오늘(KST) 기준으로 아직 '찾는 중'인지
function isSeeking(t) {
  const until = t && t.seeking_until;
  return !!(until && /^\d{4}-\d{2}-\d{2}$/.test(String(until)) && String(until) >= todayKst());
}

// 켜기(또는 연장): 오늘부터 30일 뒤까지. 끄기: 기한을 비움.
async function setSeeking(userId, on) {
  const until = on ? addDaysYmd(todayKst(), SEEKING_DAYS) : null;
  await run('UPDATE freelancer_profiles SET seeking_until = ?, seeking_remind_at = NULL WHERE user_id = ?', [until, userId]);
  return until;
}

// 계약 체결 시 자동으로 끄기(이미 꺼져 있으면 아무 일도 없음)
async function stopSeekingOnContract(userId) {
  if (!userId) return;
  await run('UPDATE freelancer_profiles SET seeking_until = NULL, seeking_remind_at = NULL WHERE user_id = ? AND seeking_until IS NOT NULL', [userId]);
}

// 6시간마다 도는 정기 확인: 기한이 오늘~3일 뒤인 프리랜서에게 연장 안내 1회
async function checkSeekingExpiryReminders() {
  const today = todayKst();
  const rows = await all(
    `SELECT user_id, seeking_until FROM freelancer_profiles
     WHERE seeking_until IS NOT NULL AND seeking_remind_at IS NULL AND seeking_until >= ? AND seeking_until <= ?`,
    [today, addDaysYmd(today, SEEKING_REMIND_DAYS)]
  );
  let sent = 0;
  for (const r of rows) {
    await run('UPDATE freelancer_profiles SET seeking_remind_at = ? WHERE user_id = ?', [new Date().toISOString().slice(0, 19).replace('T', ' '), r.user_id]);
    const [, m, d] = String(r.seeking_until).split('-').map(Number);
    const title = "'찾는 중' 표시가 곧 꺼져요";
    const body = `'지금 프로젝트 찾는 중' 표시가 ${m}월 ${d}일까지예요. 아직 찾고 계시면 제안 설정에서 30일 연장해 주세요.`;
    await addNotification(r.user_id, { tag: '찾는 중', title, body, link: 'proposalSettings' });
    pushTo(r.user_id, { kind: 'job', title, body, tag: `seeking-${r.user_id}`, link: 'proposalSettings' });
    sent += 1;
  }
  return sent;
}

module.exports = { isSeeking, setSeeking, stopSeekingOnContract, checkSeekingExpiryReminders, SEEKING_DAYS };
