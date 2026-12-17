const { get, all, run } = require('./db');
const { blockedIdSet } = require('./blocks');

// '내 프로필을 보지 않을 기업'(개선-026, 결재-056 승인).
// 프리랜서가 회사명(또는 사업자등록번호)으로 미리 등록한 기업에는 인재풀·맞춤 인재 추천·최근 본 인재·관심 인재·인재 상세에서
// 그 프리랜서가 보이지 않게 합니다. 차단(개선-018)과 달리 만나기 전에 지정할 수 있고, 기업에는 알리지 않습니다.
// 맞추는 기준: 사업자등록번호(숫자 10자리)가 같거나, 회사명에서 법인 표기·공백·기호를 뺀 값이 같으면 같은 기업으로 봅니다.

const MAX_HIDDEN = 10;
const NAME_MAX = 50;

const digitsOf = (v) => String(v || '').replace(/\D/g, '');

// '(주)김프리', '주식회사 김프리', '㈜ 김프리', 'KIMFREE Inc.' → 같은 비교값
function nameKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\(\s*(주|유|사|재)\s*\)|㈜|주식회사|유한회사|유한책임회사|사단법인|재단법인|\b(co|corp|inc|ltd|llc)\b\.?/g, '')
    .replace(/[\s.,·()\[\]{}'"&_\-\/]/g, '');
}

// 회사명 비교값·사업자번호 중 있는 것으로 찾는 조건(둘 중 하나 이상은 비어 있지 않을 때만 부름)
function matchWhere(key, bizNo) {
  const conds = [], params = [];
  if (key) { conds.push('name_key = ?'); params.push(key); }
  if (bizNo) { conds.push('biz_no = ?'); params.push(bizNo); }
  return { where: conds.join(' OR '), params };
}

async function listHiddenCompanies(userId) {
  const rows = await all(
    'SELECT id, name, biz_no, created_at FROM profile_hidden_companies WHERE user_id = ? ORDER BY id DESC',
    [Number(userId)]
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name, // 사업자번호만 넣었으면 빈 값(화면에서 번호를 제목으로 보여 줌)
    biz_no: r.biz_no ? `${r.biz_no.slice(0, 3)}-${r.biz_no.slice(3, 5)}-${r.biz_no.slice(5)}` : '',
    created_at: r.created_at,
  }));
}

// 등록: { ok } 또는 { error, status }
async function addHiddenCompany(userId, rawName, rawBizNo) {
  const name = String(rawName || '').trim().slice(0, NAME_MAX);
  const bizNo = digitsOf(rawBizNo);
  const key = nameKey(name);
  if (!key && !bizNo) return { status: 400, error: '회사명이나 사업자등록번호를 입력해 주세요.' };
  if (bizNo && bizNo.length !== 10) return { status: 400, error: '사업자등록번호는 숫자 10자리로 입력해 주세요.' };
  const uid = Number(userId);
  const cnt = await get('SELECT COUNT(*) AS n FROM profile_hidden_companies WHERE user_id = ?', [uid]);
  const { where, params } = matchWhere(key, bizNo);
  const dup = await get(`SELECT id FROM profile_hidden_companies WHERE user_id = ? AND (${where}) LIMIT 1`, [uid, ...params]);
  if (dup) return { status: 409, error: '이미 등록한 기업이에요.' };
  if (Number(cnt && cnt.n) >= MAX_HIDDEN) return { status: 400, error: `최대 ${MAX_HIDDEN}곳까지 등록할 수 있어요.` };
  await run(
    'INSERT INTO profile_hidden_companies (user_id, name, name_key, biz_no) VALUES (?, ?, ?, ?)',
    [uid, name, key, bizNo]
  );
  return { ok: true };
}

async function removeHiddenCompany(userId, id) {
  await run('DELETE FROM profile_hidden_companies WHERE user_id = ? AND id = ?', [Number(userId), Number(id)]);
}

// 이 기업을 '보지 않을 기업'으로 등록한 프리랜서 id 모음
async function hiddenFromCompanySet(companyUserId) {
  const c = await get('SELECT name, biz_reg_no FROM companies WHERE user_id = ?', [Number(companyUserId)]);
  if (!c) return new Set();
  const key = nameKey(c.name);
  const bizNo = digitsOf(c.biz_reg_no);
  if (!key && !bizNo) return new Set();
  const { where, params } = matchWhere(key, bizNo);
  const rows = await all(`SELECT DISTINCT user_id FROM profile_hidden_companies WHERE ${where}`, params);
  return new Set(rows.map((r) => Number(r.user_id)));
}

// 기업 화면에서 뺄 프리랜서: 차단 관계 + 이 기업을 보지 않을 기업으로 등록한 프리랜서
async function excludedTalentSet(companyUserId) {
  const [blocked, hidden] = await Promise.all([blockedIdSet(companyUserId), hiddenFromCompanySet(companyUserId)]);
  for (const id of hidden) blocked.add(id);
  return blocked;
}

// 인재 상세: 등록돼 있어도 프리랜서가 먼저 이 기업 공고에 지원했거나 함께한 프로젝트가 있으면 이미 아는 사이라 보여 줍니다.
async function isHiddenFromCompany(companyUserId, freelancerId) {
  const hidden = await hiddenFromCompanySet(companyUserId);
  if (!hidden.has(Number(freelancerId))) return false;
  const applied = await get(
    'SELECT a.id FROM applications a JOIN jobs j ON j.id = a.job_id WHERE j.company_id = ? AND a.freelancer_id = ? LIMIT 1',
    [Number(companyUserId), Number(freelancerId)]
  );
  if (applied) return false;
  const project = await get('SELECT id FROM projects WHERE company_id = ? AND freelancer_id = ? LIMIT 1', [Number(companyUserId), Number(freelancerId)]);
  return !project;
}

module.exports = { MAX_HIDDEN, nameKey, listHiddenCompanies, addHiddenCompany, removeHiddenCompany, hiddenFromCompanySet, excludedTalentSet, isHiddenFromCompany };
