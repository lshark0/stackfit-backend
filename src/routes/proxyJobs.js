const express = require('express');
const crypto = require('crypto');
const { run, get, all } = require('../db');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { hashPassword, signToken } = require('../auth');
const { normalizeMobile, normalizeEmail } = require('../contact');
const { addNotification, pushTo } = require('../notify');
const { createJob, withCompanyAndStack, bizVerified } = require('./jobs');
const { verifyBusiness, saveBusiness } = require('../bizCheck');

// 공고 대리 등록 운영 원칙: 김프리는 기업이 정한 공고 내용을 '게시만' 대신하고, 대가를 받지 않습니다.
// 지원자 열람·선별·면접 조율·연결은 하지 않습니다(관리자도 지원자 목록을 볼 수 없고, 지원 수만 봅니다).

// 관리자 공고 대리 등록: 초기에 공고를 먼저 채우기 위해, 기업 담당자의 동의를 받아 관리자가 공고를 대신 올립니다.
//  - 이미 가입한 기업: 그 기업 계정으로 공고를 올리고 기업에 알립니다(기업이 직접 수정·마감 가능).
//  - 가입 전 기업: 담당자 이메일로 기업 계정을 대신 만들고, '계정 연결 링크'를 담당자에게 보내 비밀번호를 정하게 합니다.
//    연결 전에는 비밀번호를 아무도 모르므로 로그인할 수 없고, 지원이 오면 관리자에게 알려 연결을 안내하게 합니다.
// 대리 등록한 공고에는 '김프리 대리 등록' 표시가 붙습니다.
const router = express.Router();
wrapAllRoutes(router);
router.use(requireAuth, requireAdmin);

const CLAIM_DAYS = 30;
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

// 계정 연결 링크(30일). 새로 만들면 이전 링크는 쓸 수 없습니다(nonce 교체).
async function newClaimLink(req, userId) {
  const nonce = crypto.randomBytes(12).toString('hex');
  await run('UPDATE users SET claim_nonce = ? WHERE id = ? AND claim_pending = 1', [nonce, userId]);
  const token = signToken({ purpose: 'company_claim', uid: userId, n: nonce }, CLAIM_DAYS * 86400);
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base.replace(/\/$/, '')}/?claim=${encodeURIComponent(token)}`;
}

// 기업 검색(회사명·담당자·계정 이메일)
router.get('/companies', async (req, res) => {
  const q = clip(req.query.q, 60);
  if (!q) return res.json({ companies: [] });
  const like = `%${q.toLowerCase()}%`;
  const rows = await all(
    `SELECT u.id, u.email, u.claim_pending, c.name, c.contact_person, c.biz_verified_at
     FROM users u JOIN companies c ON c.user_id = u.id
     WHERE u.role = 'company' AND (LOWER(c.name) LIKE ? OR LOWER(c.contact_person) LIKE ? OR LOWER(u.email) LIKE ?)
     ORDER BY c.name LIMIT 20`,
    [like, like, like]
  );
  res.json({ companies: rows.map((r) => ({ id: r.id, name: r.name, contactPerson: r.contact_person, email: r.email, claimPending: Number(r.claim_pending) === 1, bizVerified: !!r.biz_verified_at })) });
});

// 가입 전 기업의 계정을 대신 만들기(담당자 동의 필수)
router.post('/companies', async (req, res) => {
  const b = req.body || {};
  if (b.consent !== true) return res.status(400).json({ error: '기업 담당자에게 대리 등록 동의를 받았는지 확인해주세요.' });
  const name = clip(b.name, 60);
  const contactPerson = clip(b.contactPerson, 60);
  const email = normalizeEmail(b.email);
  const phone = b.phone ? normalizeMobile(b.phone) : '';
  if (!name) return res.status(400).json({ error: '회사명을 적어주세요.' });
  if (!contactPerson) return res.status(400).json({ error: '담당자 이름을 적어주세요.' });
  if (!email) return res.status(400).json({ error: '담당자 이메일을 정확히 적어주세요. 계정 연결과 로그인에 쓰여요.' });
  if (b.phone && !phone) return res.status(400).json({ error: '담당자 휴대폰 번호를 정확히 적어주세요.' });
  if (await get('SELECT id FROM users WHERE email = ?', [email])) {
    return res.status(409).json({ error: '이미 가입된 이메일이에요. 위의 기업 검색에서 찾아 선택해주세요.' });
  }
  // 아무도 모르는 임의 비밀번호로 만들어, 계정 연결(비밀번호 설정) 전에는 로그인할 수 없게 합니다.
  const { hash, salt } = hashPassword(crypto.randomBytes(24).toString('hex'));
  const r = await run(
    'INSERT INTO users (email, password_hash, password_salt, role, claim_pending, proxy_created_by, signup_source) VALUES (?,?,?,?,1,?,?)',
    [email, hash, salt, 'company', req.user.id, 'proxy']
  );
  const id = Number(r.lastInsertRowid);
  await run('INSERT INTO companies (user_id, name, contact_person, phone, email) VALUES (?,?,?,?,?)', [id, name, contactPerson, phone || '', email]);
  res.status(201).json({ company: { id, name, contactPerson, email, claimPending: true }, claimLink: await newClaimLink(req, id) });
});

// 계정 연결 링크 다시 만들기(연결 전 기업만)
router.post('/companies/:id/claim-link', async (req, res) => {
  const id = Number(req.params.id);
  const u = await get("SELECT id FROM users WHERE id = ? AND role = 'company' AND claim_pending = 1", [id]);
  if (!u) return res.status(404).json({ error: '계정 연결을 기다리는 기업이 아니에요.' });
  res.json({ claimLink: await newClaimLink(req, id) });
});

// 대리 등록할 기업의 사업자등록 확인(담당자에게 받은 사업자등록증 정보로)
router.post('/companies/:id/business', async (req, res) => {
  const id = Number(req.params.id);
  if (!(await get("SELECT id FROM users WHERE id = ? AND role = 'company'", [id]))) return res.status(404).json({ error: '기업을 찾을 수 없어요.' });
  const r = await verifyBusiness(req.body || {});
  if (!r.ok) return res.status(400).json({ error: r.error });
  await saveBusiness(id, r);
  res.json({ ok: true, method: r.method, status: r.status });
});

// 공고 대리 등록
router.post('/jobs', async (req, res) => {
  const b = req.body || {};
  if (b.consent !== true) return res.status(400).json({ error: '기업 담당자에게 대리 등록 동의를 받았는지 확인해주세요.' });
  const companyId = Number(b.companyId);
  const company = await get(
    "SELECT u.id, u.claim_pending, c.name FROM users u JOIN companies c ON c.user_id = u.id WHERE u.id = ? AND u.role = 'company'",
    [companyId]
  );
  if (!company) return res.status(404).json({ error: '기업을 찾을 수 없어요.' });
  if (!(await bizVerified(company.id))) {
    return res.status(400).json({ error: '이 기업의 사업자등록 확인을 먼저 해주세요.', code: 'BIZ_REQUIRED' });
  }
  const job = await createJob(company.id, b, { proxyBy: req.user.id });
  if (!job) return res.status(400).json({ error: '공고 제목은 필수입니다.' });
  if (Number(company.claim_pending) !== 1) {
    const title = '김프리가 공고를 대신 등록했어요';
    const body = `"${job.title}" 공고를 요청하신 내용으로 등록했어요. 내용을 확인하고 언제든 수정·마감할 수 있어요.`;
    await addNotification(company.id, { tag: '공고', title, body: body.slice(0, 80), link: `jobDetail:${job.id}` });
    pushTo(company.id, { kind: 'result', title, body: body.slice(0, 100), tag: `proxy-job-${job.id}`, link: `jobDetail:${job.id}` });
  }
  res.status(201).json(await withCompanyAndStack(job));
});

// 관리자가 대신 만든 기업 계정 목록 — 공고가 없거나 삭제된 기업도 보이게 합니다(가입 경로 'proxy').
router.get('/accounts', async (req, res) => {
  const rows = await all(
    `SELECT u.id, u.email, u.claim_pending, u.created_at, c.name, c.contact_person, c.phone, c.biz_verified_at,
       (SELECT COUNT(*) FROM jobs j WHERE j.company_id = u.id) AS jobs
     FROM users u LEFT JOIN companies c ON c.user_id = u.id
     WHERE u.role = 'company' AND (u.signup_source = 'proxy' OR u.proxy_created_by IS NOT NULL)
     ORDER BY u.created_at DESC, u.id DESC LIMIT 100`
  );
  res.json({
    accounts: rows.map((r) => ({
      id: r.id, name: r.name || '회사명 미입력', contactPerson: r.contact_person || '', email: r.email, phone: r.phone || '',
      createdAt: r.created_at, claimPending: Number(r.claim_pending) === 1, jobs: Number(r.jobs) || 0, bizVerified: !!r.biz_verified_at,
      // 담당자가 아직 넘겨받지 않았고 공고도 없는 계정만 정리(삭제)할 수 있습니다.
      deletable: Number(r.claim_pending) === 1 && Number(r.jobs) === 0,
    })),
  });
});

// 대신 만든 기업 계정 정보 수정(회사명·담당자·이메일·휴대폰) — 담당자가 넘겨받기 전에만.
// 넘겨받은 뒤에는 기업이 직접 관리합니다. 이메일을 바꾸면 이전 계정 연결 링크는 쓸 수 없게 하고 새 링크를 돌려줍니다
// (잘못된 주소로 링크가 나갔을 수 있으므로).
router.patch('/accounts/:id', async (req, res) => {
  const id = Number(req.params.id);
  const u = await get(
    `SELECT u.id, u.email, u.claim_pending FROM users u
     WHERE u.id = ? AND u.role = 'company' AND (u.signup_source = 'proxy' OR u.proxy_created_by IS NOT NULL)`,
    [id]
  );
  if (!u) return res.status(404).json({ error: '관리자가 대신 만든 기업 계정이 아니에요.' });
  if (Number(u.claim_pending) !== 1) return res.status(400).json({ error: '담당자가 이미 넘겨받은 계정은 기업이 직접 수정해요.' });
  const b = req.body || {};
  const name = clip(b.name, 60);
  const contactPerson = clip(b.contactPerson, 60);
  const email = normalizeEmail(b.email);
  const phone = b.phone ? normalizeMobile(b.phone) : '';
  if (!name) return res.status(400).json({ error: '회사명을 적어주세요.' });
  if (!contactPerson) return res.status(400).json({ error: '담당자 이름을 적어주세요.' });
  if (!email) return res.status(400).json({ error: '담당자 이메일을 정확히 적어주세요. 계정 연결과 로그인에 쓰여요.' });
  if (b.phone && !phone) return res.status(400).json({ error: '담당자 휴대폰 번호를 정확히 적어주세요.' });
  const emailChanged = email !== String(u.email || '').toLowerCase();
  if (emailChanged && (await get('SELECT id FROM users WHERE email = ? AND id <> ?', [email, id]))) {
    return res.status(409).json({ error: '이미 가입된 이메일이에요. 다른 이메일을 적어주세요.' });
  }
  if (emailChanged) await run('UPDATE users SET email = ? WHERE id = ? AND claim_pending = 1', [email, id]);
  const c = await get('SELECT user_id FROM companies WHERE user_id = ?', [id]);
  if (c) await run('UPDATE companies SET name = ?, contact_person = ?, phone = ?, email = ? WHERE user_id = ?', [name, contactPerson, phone || '', email, id]);
  else await run('INSERT INTO companies (user_id, name, contact_person, phone, email) VALUES (?,?,?,?,?)', [id, name, contactPerson, phone || '', email]);
  res.json({
    account: { id, name, contactPerson, email, phone: phone || '' },
    emailChanged,
    claimLink: emailChanged ? await newClaimLink(req, id) : undefined,
  });
});

// 대신 만든 기업 계정 삭제 — 계정 연결 전이고 공고가 하나도 없을 때만(잘못 만들었거나 시험으로 만든 계정 정리용)
router.delete('/accounts/:id', async (req, res) => {
  const id = Number(req.params.id);
  const u = await get(
    `SELECT u.id, u.claim_pending, (SELECT COUNT(*) FROM jobs j WHERE j.company_id = u.id) AS jobs
     FROM users u WHERE u.id = ? AND u.role = 'company' AND (u.signup_source = 'proxy' OR u.proxy_created_by IS NOT NULL)`,
    [id]
  );
  if (!u) return res.status(404).json({ error: '관리자가 대신 만든 기업 계정이 아니에요.' });
  if (Number(u.claim_pending) !== 1) return res.status(400).json({ error: '담당자가 이미 넘겨받은 계정은 삭제할 수 없어요.' });
  if (Number(u.jobs) > 0) return res.status(400).json({ error: '공고가 있는 계정은 삭제할 수 없어요. 공고를 먼저 정리해주세요.' });
  await run('DELETE FROM users WHERE id = ?', [id]);
  res.json({ ok: true });
});

// 대리 등록한 공고 목록
router.get('/jobs', async (req, res) => {
  const rows = await all(
    `SELECT j.id, j.title, j.status, j.created_at, j.company_id, c.name AS company_name, u.claim_pending,
       (SELECT COUNT(*) FROM applications a WHERE a.job_id = j.id) AS applicants
     FROM jobs j LEFT JOIN companies c ON c.user_id = j.company_id LEFT JOIN users u ON u.id = j.company_id
     WHERE j.proxy_by IS NOT NULL ORDER BY j.id DESC LIMIT 100`
  );
  res.json({
    jobs: rows.map((r) => ({
      id: r.id, title: r.title, status: r.status, created_at: r.created_at, companyId: r.company_id,
      companyName: r.company_name || '알 수 없음', claimPending: Number(r.claim_pending) === 1, applicants: Number(r.applicants) || 0,
    })),
  });
});

module.exports = router;
