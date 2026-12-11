const { all } = require('./db');
const { isAdminEmail } = require('./middleware/requireAdmin');

// CAC(고객 획득 비용) = 마케팅비 ÷ 신규 가입자 수
// - 마케팅비는 관리자가 월·채널·대상(기업/프리랜서/공통)별로 입력합니다(marketing_spend).
// - 신규 가입자는 users.created_at(한국 시간 월)과 가입 경로(signup_source)로 셉니다.
//   관리자 계정과, 관리자가 대리 등록했지만 기업이 아직 연결하지 않은 계정(claim_pending)은 뺍니다.
// - 기업 CAC = 기업 대상 지출 ÷ 신규 기업, 프리랜서 CAC = 프리랜서 대상 지출 ÷ 신규 프리랜서,
//   전체 CAC = 모든 지출(공통 포함) ÷ 전체 신규 가입. 채널별 CAC = 그 채널 지출 ÷ 그 채널로 들어온 가입.

const KST_MS = 9 * 3600 * 1000;
const TARGETS = ['company', 'freelancer', 'all'];

function toMs(v) {
  if (!v) return null;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? null : t;
}
const kstMonth = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 7);
const cacOf = (spend, n) => (n > 0 && spend > 0 ? Math.round(spend / n) : null);

function lastMonths(count, now = Date.now()) {
  const k = new Date(now + KST_MS);
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push(new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return out;
}

async function computeCac(monthsCount = 6, now = Date.now()) {
  const months = lastMonths(monthsCount, now);
  const from = months[0];
  const spends = await all('SELECT id, month, channel, target, amount, memo, created_at FROM marketing_spend WHERE month >= ? ORDER BY month DESC, id DESC', [from]);
  const users = await all('SELECT role, email, created_at, signup_source, claim_pending FROM users');
  const signups = users
    .filter((u) => !isAdminEmail(u.email) && Number(u.claim_pending) !== 1)
    .map((u) => ({ role: u.role, source: u.signup_source || '', month: kstMonth(toMs(u.created_at) || 0) }))
    .filter((u) => u.month >= from);

  const byMonth = months.map((m) => {
    const sp = spends.filter((s) => s.month === m);
    const su = signups.filter((u) => u.month === m);
    const spend = { company: 0, freelancer: 0, all: 0 };
    for (const s of sp) spend[s.target] = (spend[s.target] || 0) + Number(s.amount);
    const total = spend.company + spend.freelancer + spend.all;
    const n = { company: su.filter((u) => u.role === 'company').length, freelancer: su.filter((u) => u.role === 'freelancer').length };
    return {
      month: m, spend: { ...spend, total }, signups: { ...n, total: n.company + n.freelancer },
      cac: { company: cacOf(spend.company, n.company), freelancer: cacOf(spend.freelancer, n.freelancer), total: cacOf(total, n.company + n.freelancer) },
    };
  });

  const chMap = {};
  for (const s of spends) {
    const c = chMap[s.channel] || (chMap[s.channel] = { channel: s.channel, spend: 0, company: 0, freelancer: 0 });
    c.spend += Number(s.amount);
  }
  for (const u of signups) {
    if (!chMap[u.source]) continue; // 돈을 쓴 채널만 표시
    chMap[u.source][u.role] += 1;
  }
  const byChannel = Object.values(chMap).map((c) => ({ ...c, total: c.company + c.freelancer, cac: cacOf(c.spend, c.company + c.freelancer) }))
    .sort((a, b) => b.spend - a.spend);

  const sum = (k) => byMonth.reduce((a, m) => a + m.spend[k], 0);
  const nsum = (k) => byMonth.reduce((a, m) => a + m.signups[k], 0);
  const totals = {
    spend: { company: sum('company'), freelancer: sum('freelancer'), all: sum('all'), total: sum('total') },
    signups: { company: nsum('company'), freelancer: nsum('freelancer'), total: nsum('total') },
  };
  totals.cac = { company: cacOf(totals.spend.company, totals.signups.company), freelancer: cacOf(totals.spend.freelancer, totals.signups.freelancer), total: cacOf(totals.spend.total, totals.signups.total) };

  return {
    months, byMonth, byChannel, totals,
    spends: spends.map((s) => ({ id: s.id, month: s.month, channel: s.channel, target: s.target, amount: Number(s.amount), memo: s.memo || '' })),
  };
}

// 입력값 검사: month 'YYYY-MM', channel 영문 식별자, target, amount 1원~10억 원
function parseSpend(body) {
  const b = body || {};
  const month = String(b.month || '').trim();
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) return { error: '월을 YYYY-MM 형식으로 입력해주세요.' };
  const channel = String(b.channel || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40);
  if (!channel) return { error: '채널을 골라주세요.' };
  const target = TARGETS.includes(b.target) ? b.target : null;
  if (!target) return { error: '대상을 골라주세요.' };
  const amount = Number(String(b.amount || '').replace(/[^0-9]/g, ''));
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000000000) return { error: '금액을 1원 ~ 10억 원 사이로 입력해주세요.' };
  const memo = String(b.memo || '').trim().slice(0, 200) || null;
  return { month, channel, target, amount, memo };
}

module.exports = { computeCac, parseSpend, lastMonths };
