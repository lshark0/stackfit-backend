const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { run, get, all } = require('../db');
const { requireAuth, requireRole } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { verifySessionToken } = require('../auth');
const { computeMatch, stackCounts } = require('../match');
const { scoreMatch } = require('../recommend');
const { matchesCategory } = require('../stackCatalog');
const { getRatingSummary, getRatingSummaries } = require('../ratings');
const { signedFileUrl } = require('../fileAccess');
const { normalizeEmail } = require('../contact');
const { grantReferralRewardLater } = require('../referralReward');
const { notifyAdmins } = require('../notify');
const { notifyNewJobLater } = require('../coldStart');
const { normalizeDate } = require('../workConditions');
const { blockedIdSet } = require('../blocks');
const { companyResponseStats } = require('../applicationViews');

// 잡코리아 문의·신고 양식과 동일한 첨부 가능 파일 종류(용량 10MB)
const REPORT_ATTACH_EXT = ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.hwp', '.jpg', '.jpeg', '.gif', '.png', '.pdf', '.zip'];
const reportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = ('.' + (file.originalname.split('.').pop() || '')).toLowerCase();
    if (!REPORT_ATTACH_EXT.includes(ext)) {
      return cb(new Error('MS Office, 한글(HWP), jpg, gif, png, pdf, zip 파일만 첨부할 수 있어요.'));
    }
    cb(null, true);
  },
});
function fixFilenameEncoding(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); } catch (e) { return name; }
}

// SI/공공 프로젝트에서 흔히 쓰는 업무 구분과 기술등급
const DUTY_OPTIONS = ['PM', 'PL', 'TA', 'SA', 'SE', 'DBA', '개발자', 'QA', '보안', '감리', '기타'];
const GRADE_OPTIONS = ['초급', '중급', '고급', '특급'];
const pickFrom = (value, options, fallback) => (options.includes(value) ? value : fallback);

const router = express.Router();
wrapAllRoutes(router);

// 토큰이 있으면 req.user를 채우되, 없어도 통과시킴 (공고 목록은 비로그인도 조회 가능)
// 폐기된 토큰(비밀번호 변경 전 발급·탈퇴 계정)은 로그인하지 않은 것으로 봅니다(requireAuth와 같은 기준).
function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const payload = token ? verifySessionToken(token) : null;
  req.user = null;
  if (!payload) return next();
  require('../tokenRevocation').isTokenActive(payload).then((ok) => {
    req.user = ok ? payload : null;
    next();
  }, next);
}

function baseJob(job, companyName, rating) {
  return {
    ...job,
    org: companyName || '알 수 없음',
    stack: JSON.parse(job.stack_json),
    certs: JSON.parse(job.certs_json || '[]'),
    d_day: dDay(job.deadline),
    ...rating,
  };
}

async function withCompanyAndStack(job) {
  const company = await get('SELECT name, biz_verified_at FROM companies WHERE user_id = ?', [job.company_id]);
  const rating = await getRatingSummary(job.company_id);
  // 공고 상세에 '사업자 확인 기업' 표시를 위해 확인 여부만 내려줍니다.
  return { ...baseJob(job, company ? company.name : null, rating), bizVerified: !!(company && company.biz_verified_at) };
}

// 공고 탐색 정렬(개선-028). rows는 최신 등록순으로 읽은 원래 순서입니다(최신순 기준).
// - latest: 최신 등록순
// - deadline: 마감일이 가까운 순(마감일 없는 '채용시 마감' 공고는 맨 뒤)
// - start: 투입 예정일이 빠른 순(투입일 '협의'는 맨 뒤)
const JOB_SORTS = ['latest', 'deadline', 'start'];
function sortJobsBy(list, sort, rows) {
  if (!JOB_SORTS.includes(sort)) return list;
  const latestRank = new Map(rows.map((r, i) => [r.id, i]));
  const base = new Map(list.map((j, i) => [j.id, i])); // 같은 값이면 지금 순서(추천 점수 순 등) 유지
  const dateKey = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const byDate = (field) => (a, b) => {
    // 이미 마감일이 지난 공고(비로그인 목록에 남아 있을 수 있음)는 마감 임박으로 보지 않고 뒤로 보냅니다.
    const key = (j) => (field === 'deadline' && j.d_day === '마감' ? null : dateKey(j[field]));
    const da = key(a), db = key(b);
    if (da && db && da !== db) return da < db ? -1 : 1;
    if (!da !== !db) return da ? -1 : 1; // 날짜 없는 공고는 뒤로
    return base.get(a.id) - base.get(b.id);
  };
  if (sort === 'latest') list.sort((a, b) => latestRank.get(a.id) - latestRank.get(b.id));
  else if (sort === 'deadline') list.sort(byDate('deadline'));
  else if (sort === 'start') list.sort(byDate('start_date'));
  return list;
}

// 마감일 문자열('YYYY-MM-DD')을 D-day 라벨로 변환 (잡코리아 스타일)
function dDay(deadline) {
  if (!deadline) return '채용시 마감';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(deadline + 'T00:00:00');
  if (Number.isNaN(target.getTime())) return '채용시 마감';
  const diffDays = Math.round((target - today) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return '마감';
  if (diffDays === 0) return '오늘마감';
  return `D-${diffDays}`;
}

// 근무지 지역 목록 — 프론트엔드(공고 등록·공고 탐색)의 LOCATION_OPTIONS와 같은 값입니다.
const LOCATION_REGIONS = ['서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종',
  '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '협의'];

router.get('/', optionalAuth, async (req, res) => {
  const { q, category, duty, grade, location } = req.query;
  // 기업 회원은 "등록한 공고" 화면에서 자신의 공고만, 마감 여부와 관계없이 모두 봐야 합니다.
  // (마감된 공고를 확인/재등록할 곳이 없다는 문제를 막기 위함) 그 외(프리랜서·비로그인)는 열려있는 공고만 봅니다.
  let rows = req.user && req.user.role === 'company'
    ? await all('SELECT * FROM jobs WHERE company_id = ? ORDER BY created_at DESC, id DESC', [req.user.id])
    : await all("SELECT * FROM jobs WHERE status = 'open' ORDER BY created_at DESC, id DESC");
  // 로그인한 프리랜서에게는 차단 관계인 기업의 공고를 빼고 보여 줍니다(개선-018).
  if (req.user && req.user.role === 'freelancer') {
    const blocked = await blockedIdSet(req.user.id);
    if (blocked.size) rows = rows.filter((j) => !blocked.has(Number(j.company_id)));
  }

  // N+1 방지: 회사명/평점을 각각 한 번의 쿼리로 일괄 조회한 뒤 메모리에서 조합합니다.
  const companyIds = [...new Set(rows.map((j) => j.company_id))];
  const companyRows = companyIds.length
    ? await all(`SELECT user_id, name, biz_verified_at FROM companies WHERE user_id IN (${companyIds.map(() => '?').join(',')})`, companyIds)
    : [];
  const companyNameById = Object.fromEntries(companyRows.map((c) => [c.user_id, c.name]));
  const bizVerifiedById = Object.fromEntries(companyRows.map((c) => [c.user_id, !!c.biz_verified_at]));
  const ratingById = await getRatingSummaries(companyIds);

  let jobs = rows.map((j) => baseJob(j, companyNameById[j.company_id], ratingById[j.company_id] || { rating_avg: null, rating_count: 0 }));

  if (q) {
    const needle = String(q).toLowerCase();
    jobs = jobs.filter(j =>
      j.title.toLowerCase().includes(needle) ||
      j.org.toLowerCase().includes(needle) ||
      j.stack.some(s => s.toLowerCase().includes(needle))
    );
  }
  if (category && category !== '전체') {
    // 공고에 저장된 분류값 또는 요구 기술이 해당 분야에 속하면 포함합니다.
    jobs = jobs.filter(j => j.category === category || matchesCategory(j.stack, category));
  }
  if (duty && duty !== '전체') {
    jobs = jobs.filter(j => j.duty === duty);
  }
  if (grade && grade !== '전체') {
    jobs = jobs.filter(j => j.grade === grade);
  }
  if (location && location !== '전체') {
    const needle = String(location).trim().toLowerCase();
    if (needle === '원격') {
      // "서울 종로, 원격 가능"처럼 원격 근무를 함께 적은 공고도 포함합니다.
      jobs = jobs.filter(j => /원격|재택/.test(j.location || ''));
    } else if (LOCATION_REGIONS.includes(needle)) {
      // 근무지는 "지역 + 상세 위치"(예: "경기 판교")로 저장되므로 지역은 앞부분으로 비교합니다.
      // (포함 여부로 비교하면 "경기 광주"가 '광주' 필터에 걸립니다)
      jobs = jobs.filter(j => (j.location || '').trim().startsWith(needle));
    } else {
      jobs = jobs.filter(j => (j.location || '').toLowerCase().includes(needle));
    }
  }

  let profileStack = [];
  let myProfile = null; // 추천 점수 계산용(홈 '나에게 맞는 프로젝트'와 같은 기준)
  let appliedJobIds = new Set();
  let savedJobIds = new Set();
  if (req.user && req.user.role === 'freelancer') {
    const p = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
    profileStack = p ? JSON.parse(p.stack_json) : [];
    if (p) myProfile = { ...p, stack: profileStack, certs: JSON.parse(p.certs_json || '[]') };
    const applied = await all('SELECT job_id FROM applications WHERE freelancer_id = ?', [req.user.id]);
    const saved = await all('SELECT job_id FROM saved_jobs WHERE freelancer_id = ?', [req.user.id]);
    appliedJobIds = new Set(applied.map(a => a.job_id));
    savedJobIds = new Set(saved.map(s => s.job_id));
  }

  // 잡코리아 스타일: 지원자 수(경쟁률)를 카드에서도 보여줍니다.
  const jobIds = jobs.map((j) => j.id);
  const applicantCountRows = jobIds.length
    ? await all(`SELECT job_id, COUNT(*) AS c FROM applications WHERE job_id IN (${jobIds.map(() => '?').join(',')}) GROUP BY job_id`, jobIds)
    : [];
  const applicantCountByJobId = Object.fromEntries(applicantCountRows.map((r) => [r.job_id, Number(r.c)]));

  // 잡코리아 스타일: 기업에게는 등록한 공고의 조회수(공고 성과)도 보여줍니다.
  let viewCountByJobId = {};
  if (req.user && req.user.role === 'company' && jobIds.length) {
    const viewCountRows = await all(`SELECT job_id, COUNT(*) AS c FROM job_views WHERE job_id IN (${jobIds.map(() => '?').join(',')}) GROUP BY job_id`, jobIds);
    viewCountByJobId = Object.fromEntries(viewCountRows.map((r) => [r.job_id, Number(r.c)]));
  }
  // 기업에게는 공고별 '아직 확인 안 한 지원서'(검토중이면서 지원자 목록을 열어 보지 않은 것) 수를 보여줍니다(개선-024).
  let unviewedByJobId = {};
  if (req.user && req.user.role === 'company' && jobIds.length) {
    const unviewedRows = await all(
      `SELECT job_id, COUNT(*) AS c FROM applications
       WHERE job_id IN (${jobIds.map(() => '?').join(',')}) AND status = 'submitted' AND viewed_at IS NULL
       GROUP BY job_id`,
      jobIds
    );
    unviewedByJobId = Object.fromEntries(unviewedRows.map((r) => [r.job_id, Number(r.c)]));
  }

  const result = jobs.map(j => {
    const row = {
      ...j,
      match: computeMatch(j.stack, profileStack),
      ...stackCounts(j.stack, profileStack),
      applied: appliedJobIds.has(j.id),
      saved: savedJobIds.has(j.id),
      applicantCount: applicantCountByJobId[j.id] || 0,
      viewCount: viewCountByJobId[j.id] || 0,
    };
    if (req.user && req.user.role === 'company') row.unviewedCount = unviewedByJobId[j.id] || 0;
    // 프리랜서에게는 홈 추천과 같은 기준의 추천 점수·점수 내역을 붙입니다(기업 평점·사업자 확인 반영).
    if (myProfile) {
      const r = scoreMatch(
        { ...j, bizVerified: bizVerifiedById[j.company_id] },
        myProfile,
        { rating_avg: j.rating_avg, rating_count: j.rating_count }
      );
      row.score = r.score; row.breakdown = r.breakdown; row.reasons = r.reasons;
      row.matchedStack = r.matched;
    }
    return row;
  });
  // 프리랜서에게는 추천 점수가 높은 공고부터(같으면 스택 일치 순) 보여줍니다.
  if (req.user && req.user.role === 'freelancer') {
    result.sort((a, b) => ((b.score ?? -1) - (a.score ?? -1)) || (b.match - a.match));
  }
  // 공고 탐색 정렬(개선-028): 프리랜서·비로그인은 최신순·마감 임박순·투입 빠른 순을 고를 수 있습니다.
  // (기본값은 지금과 같음 — 프리랜서는 추천 점수 순, 비로그인은 최신 등록순) 같은 값끼리는 기본 순서를 유지합니다.
  if (!(req.user && req.user.role === 'company')) {
    sortJobsBy(result, req.query.sort, rows);
  }
  // 기업의 '등록한 공고'는 모집 중인 공고를 위에, 마감된 공고(직접 마감·마감일 경과)를 아래에 둡니다.
  // 각 묶음 안에서는 기존 순서(최신 등록순)를 유지합니다.
  if (req.user && req.user.role === 'company') {
    const isClosed = (j) => j.status !== 'open' || j.d_day === '마감';
    result.sort((a, b) => Number(isClosed(a)) - Number(isClosed(b)));
  }

  let finalResult = req.query.saved === 'true' ? result.filter(j => j.saved) : result;
  // 공고 탐색(매칭률 순) 목록에서는 마감된 공고를 제외합니다.
  // 단, 저장한 공고 목록에서는 계속 볼 수 있도록 둡니다.
  if (req.user && req.user.role === 'freelancer' && req.query.saved !== 'true') {
    finalResult = finalResult.filter(j => j.d_day !== '마감');
  }
  res.json({ jobs: finalResult });
});

// 잡코리아 스타일: 프리랜서가 최근 조회한 공고 목록 ("최근 본 공고")
// /:id 라우트보다 먼저 등록해야 'recent-views'가 :id로 잡히지 않습니다.
router.get('/recent-views', requireAuth, requireRole('freelancer'), async (req, res) => {
  let rows = await all(
    `SELECT j.* FROM jobs j
     JOIN (
       SELECT job_id, MAX(created_at) AS viewed_at
       FROM job_views
       WHERE freelancer_id = ?
       GROUP BY job_id
     ) v ON v.job_id = j.id
     ORDER BY v.viewed_at DESC
     LIMIT 10`,
    [req.user.id]
  );
  // 차단 관계인 기업의 공고는 최근 본 공고에서도 뺍니다(공고 목록과 같은 기준, 개선-018 보완).
  const blocked = await blockedIdSet(req.user.id);
  if (blocked.size) rows = rows.filter((j) => !blocked.has(Number(j.company_id)));
  const p = await get('SELECT stack_json FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  const profileStack = p ? JSON.parse(p.stack_json) : [];
  const jobs = [];
  for (const row of rows) {
    const full = await withCompanyAndStack(row);
    // 마감된 공고는 최근 본 목록에서 더 이상 노출하지 않습니다(다른 공고 목록과 동일한 기준).
    if (full.status !== 'open' || full.d_day === '마감') continue;
    jobs.push({ ...full, match: computeMatch(full.stack, profileStack), ...stackCounts(full.stack, profileStack) });
  }
  res.json({ jobs });
});

// 잡코리아 스타일: 내가 접수한 문의·신고 내역
// /:id 라우트보다 먼저 등록해야 'my-reports'가 :id로 잡히지 않습니다.
router.get('/my-reports', requireAuth, requireRole('freelancer'), async (req, res) => {
  const rows = await all(
    `SELECT r.id, r.reason, r.content, r.reply_email, r.status, r.created_at, r.resolved_at, r.admin_note,
       r.attachment_filename, r.attachment_original_name,
       j.id AS job_id, j.title AS job_title, c.name AS company_name
     FROM job_reports r
     JOIN jobs j ON j.id = r.job_id
     LEFT JOIN companies c ON c.user_id = j.company_id
     WHERE r.freelancer_id = ?
     ORDER BY r.created_at DESC, r.id DESC`,
    [req.user.id]
  );
  res.json({
    reports: rows.map((r) => ({
      ...r,
      attachment_url: signedFileUrl(r.attachment_filename),
    })),
  });
});

// 잡코리아 스타일: 같은 분야·비슷한 기술스택의 다른 열려있는 공고를 추천합니다.
async function similarJobsFor(job, profileStack) {
  const candidates = await all("SELECT * FROM jobs WHERE status = 'open' AND id != ?", [job.id]);
  const targetStack = JSON.parse(job.stack_json);
  const scored = candidates
    .map((c) => ({
      row: c,
      dday: dDay(c.deadline),
      sameCategory: c.category === job.category ? 1 : 0,
      overlap: computeMatch(targetStack, JSON.parse(c.stack_json)),
    }))
    .filter((c) => c.dday !== '마감')
    .sort((a, b) => b.sameCategory - a.sameCategory || b.overlap - a.overlap || b.row.id - a.row.id)
    .slice(0, 4);

  const result = [];
  for (const s of scored) {
    const full = await withCompanyAndStack(s.row);
    result.push({ ...full, match: computeMatch(full.stack, profileStack), ...stackCounts(full.stack, profileStack) });
  }
  return result;
}

router.get('/:id', optionalAuth, async (req, res) => {
  const job = await get('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });
  const full = await withCompanyAndStack(job);

  let match = 0, applied = false, saved = false, following = false, profileStack = [];
  if (req.user && req.user.role === 'freelancer') {
    const p = await get('SELECT stack_json FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
    profileStack = p ? JSON.parse(p.stack_json) : [];
    match = computeMatch(full.stack, profileStack);
    applied = !!(await get('SELECT id FROM applications WHERE job_id=? AND freelancer_id=?', [job.id, req.user.id]));
    saved = !!(await get('SELECT id FROM saved_jobs WHERE job_id=? AND freelancer_id=?', [job.id, req.user.id]));
    following = !!(await get('SELECT id FROM followed_companies WHERE freelancer_id=? AND company_id=?', [req.user.id, job.company_id]));
    // 최근 본 공고 이력을 남깁니다.
    await run('INSERT INTO job_views (freelancer_id, job_id) VALUES (?, ?)', [req.user.id, job.id]);
  }

  const applicantCount = (await get('SELECT COUNT(*) AS c FROM applications WHERE job_id = ?', [job.id])).c;
  const similarJobs = await similarJobsFor(job, profileStack);
  // 이 기업의 지원서 확인 현황(개선-024): 기업 단위 집계만 내려주며, 데이터가 적으면 null
  const responseStats = await companyResponseStats(job.company_id);
  res.json({ ...full, match, ...stackCounts(full.stack, profileStack), applied, saved, following, applicantCount: Number(applicantCount), similarJobs, responseStats });
});

// 공고 저장(기업 본인 등록과 관리자 대리 등록이 함께 씁니다). 제목이 없으면 null.
async function createJob(companyId, body, { proxyBy = null } = {}) {
  const { title, stack, certs, period, rate, work_type, location, category, description, deadline, duty, grade, start_date } = body || {};
  if (!title || typeof title !== 'string' || !title.trim()) return null;
  const clamp = (v, max, fallback) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback);
  const safeStack = (Array.isArray(stack) ? stack : [])
    .filter((s) => typeof s === 'string' && s.trim())
    .slice(0, 20)
    .map((s) => s.trim().slice(0, 40));
  const safeCerts = (Array.isArray(certs) ? certs : [])
    .filter((c) => typeof c === 'string' && c.trim())
    .slice(0, 20)
    .map((c) => c.trim().slice(0, 60));
  const safeDeadline = typeof deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(deadline.trim()) ? deadline.trim() : null;

  const r = await run(
    `INSERT INTO jobs (company_id, title, stack_json, certs_json, period, rate, work_type, location, category, description, deadline, duty, grade, start_date, proxy_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      companyId,
      clamp(title, 120, title.trim()),
      JSON.stringify(safeStack),
      JSON.stringify(safeCerts),
      clamp(period, 40, '협의'),
      clamp(rate, 40, '협의'),
      clamp(work_type, 40, '협의'),
      clamp(location, 40, '협의'),
      clamp(category, 20, '인프라'),
      clamp(description, 3000, ''),
      safeDeadline,
      pickFrom(duty, DUTY_OPTIONS, null),
      pickFrom(grade, GRADE_OPTIONS, null),
      normalizeDate(start_date) || null,
      proxyBy,
    ]
  );
  const job = await get('SELECT * FROM jobs WHERE id = ?', [r.lastInsertRowid]);
  grantReferralRewardLater(companyId); // 초대받아 가입한 기업이 첫 공고를 올리면 초대한 회원에게 이용권 적립
  notifyNewJobLater(job.id); // 기술이 맞는 프리랜서·관심 기업으로 둔 프리랜서에게 새 공고 알림
  return job;
}

// 공고를 올리기 전에 구인 기업의 사업자등록을 확인했는지 봅니다(직업안정법상 구인자 사업자등록 확인 의무).
async function bizVerified(companyId) {
  const c = await get('SELECT biz_verified_at FROM companies WHERE user_id = ?', [companyId]);
  return !!(c && c.biz_verified_at);
}

router.post('/', requireAuth, requireRole('company'), async (req, res) => {
  if (!(await bizVerified(req.user.id))) {
    return res.status(400).json({ error: '공고를 등록하려면 먼저 사업자등록 확인을 해주세요. (마이페이지 > 사업자등록 확인)', code: 'BIZ_REQUIRED' });
  }
  const job = await createJob(req.user.id, req.body);
  if (!job) return res.status(400).json({ error: '공고 제목은 필수입니다.' });
  res.status(201).json(await withCompanyAndStack(job));
});

// 공고 수정 (기업 전용, 본인이 등록한 공고만)
router.put('/:id', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });

  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없거나 수정 권한이 없어요.' });

  const { title, stack, certs, period, rate, work_type, location, category, description, deadline, duty, grade, start_date } = req.body || {};
  if (!title || typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: '공고 제목은 필수입니다.' });
  }
  const clamp = (v, max, fallback) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback);
  const safeStack = Array.isArray(stack)
    ? stack.filter((s) => typeof s === 'string' && s.trim()).slice(0, 20).map((s) => s.trim().slice(0, 40))
    : JSON.parse(job.stack_json);
  const safeCerts = Array.isArray(certs)
    ? certs.filter((c) => typeof c === 'string' && c.trim()).slice(0, 20).map((c) => c.trim().slice(0, 60))
    : JSON.parse(job.certs_json || '[]');
  // 마감일: 빈 문자열이면 '상시채용'으로 되돌림(null), 유효한 날짜면 반영, 값이 아예 없으면 기존 값 유지
  const safeDeadline =
    deadline === undefined ? job.deadline
      : (typeof deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(deadline.trim()) ? deadline.trim() : null);
  const safeDuty = duty === undefined ? job.duty : pickFrom(duty, DUTY_OPTIONS, null);
  const safeGrade = grade === undefined ? job.grade : pickFrom(grade, GRADE_OPTIONS, null);
  // 투입 예정일: 값이 없으면 기존 값 유지, 빈 문자열이면 '협의'로 되돌림(null)
  const safeStart = start_date === undefined ? job.start_date : (normalizeDate(start_date) || null);

  await run(
    `UPDATE jobs SET title=?, stack_json=?, certs_json=?, period=?, rate=?, work_type=?, location=?, category=?, description=?, deadline=?, duty=?, grade=?, start_date=? WHERE id=?`,
    [
      clamp(title, 120, job.title),
      JSON.stringify(safeStack),
      JSON.stringify(safeCerts),
      clamp(period, 40, job.period),
      clamp(rate, 40, job.rate),
      clamp(work_type, 40, job.work_type),
      clamp(location, 40, job.location),
      clamp(category, 20, job.category),
      clamp(description, 3000, job.description),
      safeDeadline,
      safeDuty,
      safeGrade,
      safeStart,
      jobId,
    ]
  );
  const updated = await get('SELECT * FROM jobs WHERE id = ?', [jobId]);
  grantReferralRewardLater(req.user.id); // 수정으로 기술스택을 채운 경우도 적립 조건이 됩니다
  res.json(await withCompanyAndStack(updated));
});

// 잡코리아 스타일: 공고 복사(재등록) — 기존 공고 내용을 그대로 복사한 새 공고를 만듭니다.
// 마감일 등을 수정할 수 있도록, 프론트에서 바로 공고 수정 화면으로 이동시킵니다.
router.post('/:id/duplicate', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });

  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없거나 복사 권한이 없어요.' });
  if (!(await bizVerified(req.user.id))) {
    return res.status(400).json({ error: '공고를 등록하려면 먼저 사업자등록 확인을 해주세요. (마이페이지 > 사업자등록 확인)', code: 'BIZ_REQUIRED' });
  }

  const r = await run(
    `INSERT INTO jobs (company_id, title, stack_json, certs_json, period, rate, work_type, location, category, description, deadline, duty, grade, start_date)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      req.user.id,
      `${job.title} (복사본)`.slice(0, 120),
      job.stack_json,
      job.certs_json,
      job.period,
      job.rate,
      job.work_type,
      job.location,
      job.category,
      job.description,
      job.deadline,
      job.duty,
      job.grade,
      job.start_date,
    ]
  );
  const created = await get('SELECT * FROM jobs WHERE id = ?', [r.lastInsertRowid]);
  res.status(201).json(await withCompanyAndStack(created));
});

// 공고 저장(즐겨찾기) 토글
router.post('/:id/save', requireAuth, requireRole('freelancer'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });

  const job = await get('SELECT id FROM jobs WHERE id = ?', [jobId]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });

  const existing = await get('SELECT id FROM saved_jobs WHERE job_id=? AND freelancer_id=?', [jobId, req.user.id]);
  if (existing) {
    await run('DELETE FROM saved_jobs WHERE id = ?', [existing.id]);
    return res.json({ saved: false });
  }
  await run('INSERT INTO saved_jobs (freelancer_id, job_id) VALUES (?,?)', [req.user.id, jobId]);
  res.json({ saved: true });
});

// 잡코리아 스타일: 의심스럽거나 부적절한 공고 신고 (프리랜서 전용, 공고당 1회)
// 잡코리아 "문의·신고" 양식과 동일하게: 문의종류(reason) / 내용(content) /
// 파일첨부(attachment, 선택) / 답변받을 이메일(email)을 받습니다.
const REPORT_REASONS = ['불법/허위 채용정보', '과장/오류', '연락처 도용/사칭', '중복 등록', '차별적인 내용 포함', '기타'];
router.post('/:id/report', requireAuth, requireRole('freelancer'), (req, res) => {
  reportUpload.single('attachment')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || '업로드에 실패했어요.' });

    const jobId = Number(req.params.id);
    if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });

    const job = await get('SELECT id, title FROM jobs WHERE id = ?', [jobId]);
    if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });

    const { reason, content, email } = req.body || {};
    if (!REPORT_REASONS.includes(reason)) {
      return res.status(400).json({ error: '문의종류를 선택해주세요.' });
    }
    const safeContent = typeof content === 'string' ? content.trim().slice(0, 2000) : '';
    if (!safeContent) return res.status(400).json({ error: '내용을 입력해주세요.' });
    const safeEmail = normalizeEmail(email);
    if (!safeEmail) return res.status(400).json({ error: '답변받을 이메일을 정확히 입력해주세요.' });

    const existing = await get('SELECT id FROM job_reports WHERE freelancer_id=? AND job_id=?', [req.user.id, jobId]);
    if (existing) return res.status(409).json({ error: '이미 신고한 공고예요. 신고 내역에서 확인할 수 있어요.' });

    let attachmentFilename = null, attachmentOriginalName = null, attachmentData = null;
    if (req.file) {
      const ext = ('.' + (req.file.originalname.split('.').pop() || '')).toLowerCase();
      attachmentFilename = `${crypto.randomBytes(12).toString('hex')}${ext}`;
      attachmentOriginalName = fixFilenameEncoding(req.file.originalname).slice(0, 200);
      attachmentData = req.file.buffer;
    }

    await run(
      `INSERT INTO job_reports (freelancer_id, job_id, reason, content, reply_email, attachment_filename, attachment_original_name, attachment_data)
       VALUES (?,?,?,?,?,?,?,?)`,
      [req.user.id, jobId, reason, safeContent, safeEmail, attachmentFilename, attachmentOriginalName, attachmentData]
    );
    notifyAdmins({
      title: '공고 신고가 접수됐어요',
      body: `[${reason}] ${String(job.title || '').slice(0, 40)}`,
      link: 'adminReports', tag: `report-${jobId}`,
    });
    res.status(201).json({ reported: true });
  });
});

// 모집 마감 (기업 전용, 본인 공고만) — '채용시 마감' 공고는 사람을 뽑은 뒤 기업이 직접 마감해야
// 공고 탐색에서 내려갑니다. 마감해도 지원자·프로젝트 기록은 그대로 남습니다.
router.post('/:id/close', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없거나 마감 권한이 없어요.' });
  if (job.status === 'closed') return res.json(await withCompanyAndStack(job));
  await run("UPDATE jobs SET status = 'closed', closed_by = 'company' WHERE id = ?", [jobId]);
  res.json(await withCompanyAndStack(await get('SELECT * FROM jobs WHERE id = ?', [jobId])));
});

// 모집 다시 열기 (기업 전용) — 기업이 직접 마감했거나 마감일이 지나 마감된 공고만 다시 열 수 있습니다.
// 신고 처리로 마감된 공고는 관리자 판단이 필요하므로 열 수 없습니다.
router.post('/:id/reopen', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없거나 권한이 없어요.' });
  if (job.status === 'open') return res.json(await withCompanyAndStack(job));
  // closed_by가 생기기 전에 신고로 마감된 공고도 막습니다(처리 완료된 신고가 있으면 신고 마감으로 봅니다).
  const reportClosed = job.closed_by === 'admin' || (!job.closed_by &&
    await get("SELECT id FROM job_reports WHERE job_id = ? AND status = 'resolved' LIMIT 1", [jobId]));
  if (reportClosed) {
    return res.status(403).json({ error: '신고 처리로 마감된 공고는 다시 열 수 없어요. 고객센터로 문의해주세요.' });
  }
  if (dDay(job.deadline) === '마감') {
    return res.status(400).json({ error: '마감일이 지났어요. 공고 수정에서 마감일을 바꾼 뒤 다시 열어주세요.' });
  }
  await run("UPDATE jobs SET status = 'open', closed_by = NULL WHERE id = ?", [jobId]);
  res.json(await withCompanyAndStack(await get('SELECT * FROM jobs WHERE id = ?', [jobId])));
});

// 공고 삭제 (기업 전용, 본인이 등록한 공고만)
router.delete('/:id', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });

  const job = await get('SELECT id FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없거나 삭제 권한이 없어요.' });

  await run('DELETE FROM jobs WHERE id = ?', [jobId]);
  res.json({ deleted: true });
});

module.exports = router;
module.exports.createJob = createJob;
module.exports.withCompanyAndStack = withCompanyAndStack;
module.exports.bizVerified = bizVerified;
