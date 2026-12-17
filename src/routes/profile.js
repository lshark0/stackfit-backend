const express = require('express');
const { normalizeEducation, parseEducation } = require('../education');
const { getKimfreeHistory } = require('../kimfreeHistory');
const crypto = require('crypto');
const multer = require('multer');
const { run, get, all } = require('../db');
const { signedFileUrl } = require('../fileAccess');
const { requireAuth, requireRole } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { normalizeMobile, normalizePhone, normalizeEmail, normalizeBirthDate } = require('../contact');
const { freelancerMissingFields, FREELANCER_REQUIRED_COUNT } = require('../profileCheck');
const { findFreelancerByPhone, duplicatePhoneMessage } = require('../duplicateAccount');
const { grantReferralRewardLater } = require('../referralReward');
const { verifyBusiness, saveBusiness, businessInfo } = require('../bizCheck');
const { normalizeDate, normalizeRegions, parseRegions, PREF_WORK_TYPES } = require('../workConditions');

const { setSeeking } = require('../seeking');
const { MAX_HIDDEN, listHiddenCompanies, addHiddenCompany, removeHiddenCompany } = require('../hiddenCompanies');
const router = express.Router();
wrapAllRoutes(router);

const ALLOWED_EXT = ['.pdf', '.doc', '.docx', '.ppt', '.pptx', '.hwp'];
const EXT_LABEL = 'PDF, Word, PPT, 한글(HWP)';
const extOf = (name) => {
  const m = /\.[^.]+$/.exec(name || '');
  return m ? m[0].toLowerCase() : '';
};

// 이력서 파일은 로컬 디스크가 아니라 메모리에만 잠깐 올린 뒤, 실제 내용을 DB(resume_data)에
// 직접 저장합니다. Render 무료 플랜은 재배포 시 디스크가 초기화되어 파일이 사라지는데,
// DB는 Neon(영구 저장)이라 배포를 아무리 반복해도 이력서가 유실되지 않습니다.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 문서 파일(PPT 등)은 용량이 클 수 있어 15MB로 설정
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_EXT.includes(extOf(file.originalname))) {
      return cb(new Error(`${EXT_LABEL} 파일만 업로드할 수 있어요.`));
    }
    cb(null, true);
  },
});

// multer는 확장자만 보고, 실제 파일 내용은 검사하지 않음.
// 파일 앞부분이 해당 형식의 실제 시그니처로 시작하는지 확인해 위장 업로드를 막습니다.
// - PDF: %PDF-
// - DOCX/PPTX(OOXML): ZIP 컨테이너 시그니처 (PK\x03\x04)
// - DOC/PPT/HWP(구버전 복합 문서 포맷): OLE2 컨테이너 시그니처
const MAGIC_BYTES = {
  '.pdf': [Buffer.from('%PDF-', 'ascii')],
  '.docx': [Buffer.from([0x50, 0x4b, 0x03, 0x04])],
  '.pptx': [Buffer.from([0x50, 0x4b, 0x03, 0x04])],
  '.doc': [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  '.ppt': [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  '.hwp': [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
};
function isValidDocument(buffer, ext) {
  const signatures = MAGIC_BYTES[ext];
  if (!signatures) return false;
  return signatures.some((sig) => buffer.subarray(0, sig.length).equals(sig));
}

const clamp = (v, max, fallback = '') => (typeof v === 'string' ? v.slice(0, max) : fallback);
const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// multer/busboy가 multipart 파일명을 기본적으로 latin1로 잘못 해석해서, 한글 등
// 비-ASCII 파일명이 깨지는 문제(글자 깨짐)를 바로잡습니다. (Node.js/multer의 잘 알려진 이슈)
function fixFilenameEncoding(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); } catch (e) { return name; }
}

// 프로필 완성도: 사용자가 화면에서 실제로 채울 수 있는 항목만으로 100%에 도달 가능하도록 설계
function computeCompletion({ role_title, grade, rate, summary, stackCount, hasResume }) {
  let score = 20; // 이름은 가입 시 항상 있음
  if (role_title) score += 10;
  if (grade) score += 10;
  if (rate) score += 10;
  if (summary) score += 15;
  if (hasResume) score += 15;
  score += Math.min(stackCount, 4) * 5; // 기술스택 4개부터 만점(20)
  return Math.min(100, score);
}

// 이력서(프로필) 열람현황 — 어떤 기업이 언제 내 프로필을 봤는지 (잡코리아 스타일)
router.get('/views', requireAuth, requireRole('freelancer'), async (req, res) => {
  const rows = await all(
    `SELECT pv.created_at, c.name AS company_name, c.user_id AS company_id
     FROM profile_views pv
     JOIN companies c ON c.user_id = pv.company_id
     WHERE pv.freelancer_id = ?
     ORDER BY pv.created_at DESC, pv.id DESC
     LIMIT 50`,
    [req.user.id]
  );
  res.json({ views: rows });
});

// 로그인 후 안내 팝업용: 프리랜서는 비어 있는 필수 항목, 기업은 등록한 공고 수를 알려줍니다.
router.get('/completion', requireAuth, async (req, res) => {
  if (req.user.role === 'freelancer') {
    const p = await get(
      'SELECT role_title, grade, rate, stack_json, summary, resume_filename, phone FROM freelancer_profiles WHERE user_id = ?',
      [req.user.id]
    );
    const missing = freelancerMissingFields(p);
    return res.json({ role: 'freelancer', complete: missing.length === 0, missing, total: FREELANCER_REQUIRED_COUNT });
  }
  if (req.user.role === 'company') {
    const row = await get('SELECT COUNT(*) AS n FROM jobs WHERE company_id = ?', [req.user.id]);
    const jobCount = Number(row && row.n) || 0;
    return res.json({ role: 'company', complete: jobCount > 0, jobCount });
  }
  res.json({ role: req.user.role, complete: true });
});

router.get('/', requireAuth, async (req, res) => {
  // 가입 이메일은 연락용 이메일을 아직 입력하지 않았을 때 기본값으로 채워주기 위해 함께 내려줍니다.
  const account = await get('SELECT email, identity_verified_at FROM users WHERE id = ?', [req.user.id]);
  // 본인인증으로 가입한 회원은 이름·생년월일·성별·휴대폰(기업은 담당자명·휴대폰)을 화면에서 바꿀 수 없게 잠급니다.
  const identityVerified = !!(account && account.identity_verified_at);
  // (이메일을 제공하지 않는 소셜 계정의 임시 주소는 실제 연락처가 아니므로 제외)
  const accountEmail = account && !String(account.email).endsWith('@stackfit.local') ? account.email : '';
  if (req.user.role === 'freelancer') {
    const p = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
    // eslint-disable-next-line no-unused-vars
    const { resume_data, ...rest } = p; // 파일 원본은 화면에 필요 없으므로 응답에서 제외
    return res.json({
      ...rest,
      account_email: accountEmail,
      identity_verified: identityVerified,
      stack: JSON.parse(p.stack_json),
      certs: JSON.parse(p.certs_json || '[]'),
      education: parseEducation(p.education_json),
      pref_regions: parseRegions(p.pref_regions_json),
      resume_url: signedFileUrl(p.resume_filename),
      // 기업에게 '김프리 완료'로 보이는 프로젝트(내 프로필에서 미리 확인)
      kimfree_history: await getKimfreeHistory(req.user.id),
    });
  }
  const c = await get('SELECT * FROM companies WHERE user_id = ?', [req.user.id]);
  res.json({ ...c, account_email: accountEmail, identity_verified: identityVerified });
});

// 본인인증 결과와 다른 값으로 바꾸려는 경우(화면에서는 잠겨 있으므로 요청을 조작한 경우)
const IDENTITY_LOCKED_ERROR = '본인인증으로 확인한 이름·생년월일·성별·휴대폰 번호는 바꿀 수 없어요.';
async function isIdentityVerified(userId) {
  const u = await get('SELECT identity_verified_at FROM users WHERE id = ?', [userId]);
  return !!(u && u.identity_verified_at);
}

// [프리랜서] 제안 받기 설정 — 제안 수신 여부와, 기업에게 공개할 연락 수단(휴대폰/이메일)
router.put('/proposal-settings', requireAuth, requireRole('freelancer'), async (req, res) => {
  const current = await get(
    'SELECT phone, email, accept_proposals, share_phone, share_email, job_alerts, ai_reason FROM freelancer_profiles WHERE user_id = ?',
    [req.user.id]
  );
  const { accept_proposals, share_phone, share_email, job_alerts, ai_reason } = req.body || {};
  const flag = (v, fallback) => (v === undefined ? Number(fallback) : (v ? 1 : 0));
  const next = {
    accept_proposals: flag(accept_proposals, current.accept_proposals ?? 1),
    share_phone: flag(share_phone, current.share_phone ?? 0),
    share_email: flag(share_email, current.share_email ?? 0),
    job_alerts: flag(job_alerts, current.job_alerts ?? 1),
    ai_reason: flag(ai_reason, current.ai_reason ?? 1),
  };
  // 등록하지 않은 연락처는 공개할 수 없습니다.
  if (next.share_phone && !current.phone) {
    return res.status(400).json({ error: '프로필 수정에서 휴대폰 번호를 먼저 등록해주세요.', code: 'NO_PHONE' });
  }
  if (next.share_email && !current.email) {
    return res.status(400).json({ error: '프로필 수정에서 이메일을 먼저 등록해주세요.', code: 'NO_EMAIL' });
  }
  await run(
    'UPDATE freelancer_profiles SET accept_proposals=?, share_phone=?, share_email=?, job_alerts=?, ai_reason=? WHERE user_id=?',
    [next.accept_proposals, next.share_phone, next.share_email, next.job_alerts, next.ai_reason, req.user.id]
  );
  res.json(next);
});

// [프리랜서] '지금 프로젝트 찾는 중' 켜기·연장·끄기(개선-021) — 켜면 오늘부터 30일 유지
// '내 프로필을 보지 않을 기업'(개선-026): 목록·등록·삭제. 등록한 기업에는 인재풀·추천·인재 상세에서 내가 보이지 않음(기업에 알리지 않음)
router.get('/hidden-companies', requireAuth, requireRole('freelancer'), async (req, res) => {
  res.json({ max: MAX_HIDDEN, companies: await listHiddenCompanies(req.user.id) });
});

router.post('/hidden-companies', requireAuth, requireRole('freelancer'), async (req, res) => {
  const b = req.body || {};
  const r = await addHiddenCompany(req.user.id, b.name, b.biz_no);
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, max: MAX_HIDDEN, companies: await listHiddenCompanies(req.user.id) });
});

router.delete('/hidden-companies/:id', requireAuth, requireRole('freelancer'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: '올바르지 않은 번호입니다.' });
  await removeHiddenCompany(req.user.id, id);
  res.json({ ok: true, max: MAX_HIDDEN, companies: await listHiddenCompanies(req.user.id) });
});

router.put('/seeking', requireAuth, requireRole('freelancer'), async (req, res) => {
  const prof = await get('SELECT user_id FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  if (!prof) return res.status(400).json({ error: '프로필을 먼저 작성해주세요.' });
  const until = await setSeeking(req.user.id, !!(req.body || {}).on);
  res.json({ seeking: until ? 1 : 0, seeking_until: until });
});

// [기업] 사업자등록 확인 — 공고를 등록하려면 먼저 확인해야 합니다(직업안정법상 구인자 사업자등록 확인).
router.get('/business', requireAuth, requireRole('company'), async (req, res) => {
  res.json(businessInfo(await get('SELECT * FROM companies WHERE user_id = ?', [req.user.id])));
});
router.put('/business', requireAuth, requireRole('company'), async (req, res) => {
  const r = await verifyBusiness(req.body || {});
  if (!r.ok) return res.status(400).json({ error: r.error });
  await saveBusiness(req.user.id, r);
  res.json(businessInfo(await get('SELECT * FROM companies WHERE user_id = ?', [req.user.id])));
});

router.put('/', requireAuth, async (req, res) => {
  if (req.user.role === 'freelancer') {
    const { name, role_title, years, rate, stack, summary, grade, certs, phone, email, birthDate, gender,
      available_from, pref_work_type, pref_regions, education } = req.body || {};
    const current = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);

    // 휴대폰은 필수, 이메일은 선택입니다.
    let nextPhone = current.phone || '';
    if (phone !== undefined) {
      nextPhone = normalizeMobile(phone);
      if (!nextPhone) return res.status(400).json({ error: '휴대폰 번호를 정확히 입력해주세요. (예: 010-1234-5678)' });
    }
    if (!nextPhone) return res.status(400).json({ error: '휴대폰 번호는 필수 항목이에요.' });
    // 소셜 로그인으로 새로 만든 계정에 기존 계정의 번호를 넣으면 같은 사람이 두 번 나오므로 막습니다.
    // 번호를 바꾸지 않는 저장은 확인하지 않습니다(이미 겹쳐 있는 계정도 프로필은 고칠 수 있게).
    if (nextPhone !== (current.phone || '')) {
      const dup = await findFreelancerByPhone(nextPhone, req.user.id);
      if (dup) {
        return res.status(409).json({
          error: `${duplicatePhoneMessage(dup)} 새로 만든 이 계정은 MY > 회원탈퇴로 정리할 수 있어요.`,
        });
      }
    }
    let nextEmail = current.email || '';
    if (email !== undefined) {
      nextEmail = normalizeEmail(email);
      if (nextEmail === null) return res.status(400).json({ error: '이메일 형식이 올바르지 않아요.' });
    }
    let nextBirthDate = current.birth_date || '';
    if (birthDate !== undefined) {
      nextBirthDate = normalizeBirthDate(birthDate);
      if (nextBirthDate === null) return res.status(400).json({ error: '생년월일을 정확히 입력해주세요. (예: 20000131)' });
    }
    const nextGender = gender === undefined ? (current.gender || '') : (['남자', '여자'].includes(gender) ? gender : '');
    if (await isIdentityVerified(req.user.id)) {
      const nextName = name !== undefined ? clamp(name, 60, current.name) : current.name;
      if (nextName !== current.name || nextPhone !== (current.phone || '')
        || nextBirthDate !== (current.birth_date || '') || nextGender !== (current.gender || '')) {
        return res.status(400).json({ error: IDENTITY_LOCKED_ERROR });
      }
    }

    // 기술스택은 최대 40개(화면 선택기와 같은 한도). 경력이 긴 인프라·운영 인력은 20개를 넘기도 합니다.
    let nextStack = Array.isArray(stack) ? stack : JSON.parse(current.stack_json);
    nextStack = nextStack
      .filter((s) => typeof s === 'string' && s.trim())
      .slice(0, 40)
      .map((s) => s.trim().slice(0, 40));

    // 자격증도 기술스택처럼 배열로 받아 정리합니다.
    let nextCerts = Array.isArray(certs) ? certs : JSON.parse(current.certs_json || '[]');
    nextCerts = nextCerts
      .filter((c) => typeof c === 'string' && c.trim())
      .slice(0, 20)
      .map((c) => c.trim().slice(0, 60));

    // 근무 조건(추천 점수의 투입 시기·근무 형태·근무 지역). 값이 없으면 기존 값 유지.
    let nextAvailable = current.available_from || '';
    if (available_from !== undefined) {
      nextAvailable = normalizeDate(available_from);
      if (nextAvailable === null) return res.status(400).json({ error: '투입 가능일을 날짜로 선택해주세요.' });
    }
    const nextWorkType = pref_work_type === undefined
      ? (current.pref_work_type || '')
      : (PREF_WORK_TYPES.includes(pref_work_type) ? pref_work_type : '');
    const nextRegions = pref_regions === undefined
      ? parseRegions(current.pref_regions_json)
      : normalizeRegions(pref_regions);

    // 학력(선택). 보내지 않으면 기존 값 유지.
    const nextEducation = education === undefined ? parseEducation(current.education_json) : normalizeEducation(education);

    const GRADE_OPTIONS = ['초급', '중급', '고급', '특급'];
    const nextGrade = grade === undefined ? current.grade : (GRADE_OPTIONS.includes(grade) ? grade : null);
    const nextRoleTitle = role_title !== undefined ? clamp(role_title, 60, current.role_title) : current.role_title;
    const nextRate = rate !== undefined ? clamp(rate, 40, current.rate) : current.rate;
    const nextSummary = summary !== undefined ? clamp(summary, 2000, current.summary) : current.summary;

    const completion = computeCompletion({
      role_title: nextRoleTitle, grade: nextGrade, rate: nextRate, summary: nextSummary,
      stackCount: nextStack.length, hasResume: !!current.resume_filename,
    });
    await run(
      `UPDATE freelancer_profiles SET name=?, role_title=?, years=?, rate=?, stack_json=?, certs_json=?, summary=?, grade=?, completion=?, phone=?, email=?, birth_date=?, gender=?,
        available_from=?, pref_work_type=?, pref_regions_json=?, education_json=?, updated_at=? WHERE user_id=?`,
      [
        name !== undefined ? clamp(name, 60, current.name) : current.name,
        nextRoleTitle,
        years !== undefined ? clamp(years, 20, current.years) : current.years,
        nextRate,
        JSON.stringify(nextStack),
        JSON.stringify(nextCerts),
        nextSummary,
        nextGrade,
        completion,
        nextPhone,
        nextEmail,
        nextBirthDate,
        nextGender,
        nextAvailable || null,
        nextWorkType || null,
        JSON.stringify(nextRegions),
        JSON.stringify(nextEducation),
        nowStr(),
        req.user.id,
      ]
    );
    // 연락처를 지웠다면 공개 설정도 함께 꺼서, 빈 연락처가 공개로 남지 않게 합니다.
    if (!nextEmail) await run('UPDATE freelancer_profiles SET share_email=0 WHERE user_id=?', [req.user.id]);
    grantReferralRewardLater(req.user.id); // 초대받아 가입한 회원이 프로필을 완성하면 초대한 회원에게 이용권 적립
    const updated = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
    // eslint-disable-next-line no-unused-vars
    const { resume_data, ...rest } = updated;
    return res.json({
      ...rest, stack: JSON.parse(updated.stack_json), certs: JSON.parse(updated.certs_json || '[]'),
      education: parseEducation(updated.education_json),
      pref_regions: parseRegions(updated.pref_regions_json),
    });
  }

  const { name, contact_person, description, position, company_phone, phone, email, address } = req.body || {};
  const current = await get('SELECT * FROM companies WHERE user_id = ?', [req.user.id]);

  // 담당자 휴대폰은 필수, 회사전화·이메일·주소는 선택입니다.
  let nextPhone = current.phone || '';
  if (phone !== undefined) {
    nextPhone = normalizeMobile(phone);
    if (!nextPhone) return res.status(400).json({ error: '휴대폰 번호를 정확히 입력해주세요. (예: 010-1234-5678)' });
  }
  if (!nextPhone) return res.status(400).json({ error: '담당자 휴대폰 번호는 필수 항목이에요.' });
  let nextCompanyPhone = current.company_phone || '';
  if (company_phone !== undefined) {
    if (String(company_phone).trim() === '') nextCompanyPhone = '';
    else {
      nextCompanyPhone = normalizePhone(company_phone);
      if (!nextCompanyPhone) return res.status(400).json({ error: '회사 전화번호를 정확히 입력해주세요. (예: 02-1234-5678)' });
    }
  }
  let nextEmail = current.email || '';
  if (email !== undefined) {
    nextEmail = normalizeEmail(email);
    if (nextEmail === null) return res.status(400).json({ error: '이메일 형식이 올바르지 않아요.' });
  }
  if (await isIdentityVerified(req.user.id)) {
    const nextPerson = contact_person !== undefined ? clamp(contact_person, 60, current.contact_person) : current.contact_person;
    if ((nextPerson || '') !== (current.contact_person || '') || nextPhone !== (current.phone || '')) {
      return res.status(400).json({ error: '본인인증으로 확인한 담당자명·휴대폰 번호는 바꿀 수 없어요.' });
    }
  }

  await run(
    'UPDATE companies SET name=?, contact_person=?, description=?, contact_position=?, company_phone=?, phone=?, email=?, address=? WHERE user_id=?',
    [
      name !== undefined ? clamp(name, 60, current.name) : current.name,
      contact_person !== undefined ? clamp(contact_person, 60, current.contact_person) : current.contact_person,
      description !== undefined ? clamp(description, 500, current.description) : current.description,
      position !== undefined ? clamp(String(position).trim(), 40, current.contact_position || '') : (current.contact_position || ''),
      nextCompanyPhone,
      nextPhone,
      nextEmail,
      address !== undefined ? clamp(String(address).trim(), 200, current.address || '') : (current.address || ''),
      req.user.id,
    ]
  );
  res.json(await get('SELECT * FROM companies WHERE user_id = ?', [req.user.id]));
});

// 경력기술서(PDF/Word/PPT/한글) 업로드 — 기존 파일이 있으면 교체.
// 파일 내용을 DB(Neon)에 직접 저장하므로 서버 재배포와 무관하게 계속 보관됩니다.
router.post('/resume', requireAuth, requireRole('freelancer'), (req, res) => {
  upload.single('resume')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || '업로드에 실패했어요.' });
    if (!req.file) return res.status(400).json({ error: '파일이 첨부되지 않았어요.' });

    const ext = extOf(req.file.originalname);
    if (!isValidDocument(req.file.buffer, ext)) {
      return res.status(400).json({ error: `올바른 ${EXT_LABEL} 파일이 아니에요.` });
    }

    const current = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
    const originalName = fixFilenameEncoding(req.file.originalname);
    const filename = `${crypto.randomBytes(12).toString('hex')}${ext}`;
    const completion = computeCompletion({
      role_title: current.role_title, grade: current.grade, rate: current.rate, summary: current.summary,
      stackCount: JSON.parse(current.stack_json).length, hasResume: true,
    });
    await run(
      'UPDATE freelancer_profiles SET resume_filename=?, resume_original_name=?, resume_data=?, completion=?, updated_at=? WHERE user_id=?',
      [filename, clamp(originalName, 200, 'resume.pdf'), req.file.buffer, completion, nowStr(), req.user.id]
    );
    grantReferralRewardLater(req.user.id);
    res.status(201).json({
      resume_url: signedFileUrl(filename),
      resume_original_name: originalName,
      completion,
    });
  });
});

router.delete('/resume', requireAuth, requireRole('freelancer'), async (req, res) => {
  const current = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  const completion = computeCompletion({
    role_title: current.role_title, grade: current.grade, rate: current.rate, summary: current.summary,
    stackCount: JSON.parse(current.stack_json).length, hasResume: false,
  });
  await run(
    'UPDATE freelancer_profiles SET resume_filename=NULL, resume_original_name=NULL, resume_data=NULL, completion=? WHERE user_id=?',
    [completion, req.user.id]
  );
  res.json({ resume_url: null, completion });
});

module.exports = router;
