const { run, all, get } = require('./db');
const { isAdminEmail } = require('./middleware/requireAdmin');

// 활성 사용자(MAU·DAU) 집계
// 로그인한 회원이 API를 부르면(=앱을 쓰면) 그날(한국 시간)을 user_activity_days에 한 줄 남깁니다.
// 같은 날 두 번째부터는 메모리에서 걸러 DB에 쓰지 않습니다. 관리자 계정은 지표를 흐리지 않도록 뺍니다.
// 기록은 응답을 기다리게 하지 않고, 실패해도 요청에는 영향을 주지 않습니다.

const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const kstDay = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 10);

const seen = new Map(); // userId → 마지막으로 기록한 날
const SEEN_MAX = 20000;

function recordActivity(user, now = Date.now()) {
  if (!user || !user.id || !['freelancer', 'company'].includes(user.role)) return;
  if (isAdminEmail(user.email)) return;
  const day = kstDay(now);
  if (seen.get(user.id) === day) return;
  if (seen.size >= SEEN_MAX) seen.clear();
  seen.set(user.id, day);
  run('INSERT INTO user_activity_days (user_id, day, role) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [user.id, day, user.role])
    .catch(() => { seen.delete(user.id); });
}

// 관리자 성과 지표용 요약
//  - 오늘 DAU, 최근 30일 MAU(오늘 포함 30일), 역할별 MAU, 활성 비율(최근 30일 MAU ÷ 전체 회원)
//  - 최근 6개월 월별 MAU(달력 기준, 이번 달은 오늘까지)
async function computeActivity(now = Date.now()) {
  const today = kstDay(now);
  const from30 = kstDay(now - 29 * DAY_MS);
  const k = new Date(now + KST_MS);
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  const fromDay = [months[0] + '-01', from30].sort()[0];
  const rows = await all('SELECT user_id, day, role FROM user_activity_days WHERE day >= ?', [fromDay]);
  const first = await get('SELECT MIN(day) AS d FROM user_activity_days');
  const users = await all('SELECT id, role, email FROM users');
  const members = users.filter((u) => !isAdminEmail(u.email));

  const uniq = (list) => new Set(list.map((r) => r.user_id)).size;
  const last30 = rows.filter((r) => r.day >= from30 && r.day <= today);
  const mau = uniq(last30);
  const byRole = {
    company: uniq(last30.filter((r) => r.role === 'company')),
    freelancer: uniq(last30.filter((r) => r.role === 'freelancer')),
  };
  const monthly = months.map((m) => {
    const inM = rows.filter((r) => r.day.slice(0, 7) === m);
    return {
      month: m,
      company: uniq(inM.filter((r) => r.role === 'company')),
      freelancer: uniq(inM.filter((r) => r.role === 'freelancer')),
      total: uniq(inM),
    };
  });
  return {
    today,
    since: first && first.d ? first.d : null,
    dau: uniq(rows.filter((r) => r.day === today)),
    mau,
    byRole,
    members: members.length,
    activeRate: members.length ? Math.round((mau / members.length) * 1000) / 10 : null,
    monthly,
  };
}

module.exports = { recordActivity, computeActivity, kstDay };
