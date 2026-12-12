// '지금 프로젝트 찾는 중' 표시(개선-021)
// 프리랜서가 켜면 기업 인재풀·추천 카드에 '찾는 중' 배지가 붙고, 기업은 '찾는 중만' 필터로 모아 볼 수 있습니다.
// - 기간 제한 없음: 프리랜서가 직접 끄거나 김프리에서 계약이 체결될 때까지 유지합니다(src/routes/projects.js).
// - 켜진 상태는 seeking_until = '9999-12-31'(기한 없음)로 저장합니다. 예전 30일 기한 데이터와 같은 칸을 쓰려고 날짜 형식을 유지합니다.
// - 추천 점수에는 반영하지 않습니다(표시·필터만).
const { run } = require('./db');

const SEEKING_NO_LIMIT = '9999-12-31';

function todayKst() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 오늘(KST) 기준으로 아직 '찾는 중'인지
function isSeeking(t) {
  const until = t && t.seeking_until;
  return !!(until && /^\d{4}-\d{2}-\d{2}$/.test(String(until)) && String(until) >= todayKst());
}

// 켜기: 기한 없음. 끄기: 비움.
async function setSeeking(userId, on) {
  const until = on ? SEEKING_NO_LIMIT : null;
  await run('UPDATE freelancer_profiles SET seeking_until = ?, seeking_remind_at = NULL WHERE user_id = ?', [until, userId]);
  return until;
}

// 계약 체결 시 자동으로 끄기(이미 꺼져 있으면 아무 일도 없음)
async function stopSeekingOnContract(userId) {
  if (!userId) return;
  await run('UPDATE freelancer_profiles SET seeking_until = NULL, seeking_remind_at = NULL WHERE user_id = ? AND seeking_until IS NOT NULL', [userId]);
}

// 예전 30일 기한으로 켜져 있던 프리랜서를 기한 없음으로 바꿉니다(이미 바뀌었으면 아무 일도 없음).
async function removeSeekingDeadlines() {
  await run(
    'UPDATE freelancer_profiles SET seeking_until = ?, seeking_remind_at = NULL WHERE seeking_until IS NOT NULL AND seeking_until >= ? AND seeking_until < ?',
    [SEEKING_NO_LIMIT, todayKst(), SEEKING_NO_LIMIT]
  );
}

module.exports = { isSeeking, setSeeking, stopSeekingOnContract, removeSeekingDeadlines, SEEKING_NO_LIMIT };
