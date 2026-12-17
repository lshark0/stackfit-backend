const express = require('express');
const { run, get, all } = require('../db');
const { signedFileUrl, resumeVisibleSet } = require('../fileAccess');
const { requireAuth, requireRole } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { computeMatch, matchedStack, stackCounts } = require('../match');
const { getRatingSummary, getRatingSummaries } = require('../ratings');
const { sortPortfoliosByPeriod } = require('../periodSort');
const { matchesCategory } = require('../stackCatalog');
const { publicTalent, contactFields } = require('../contact');
const { addNotification } = require('../notify');
const { scoreMatch } = require('../recommend');
const { parseEducation } = require('../education');
const { isBlockedBetween } = require('../blocks');
const { getKimfreeHistory, getKimfreeDoneCounts } = require('../kimfreeHistory');
const { excludedTalentSet, isHiddenFromCompany } = require('../hiddenCompanies');

const router = express.Router();
wrapAllRoutes(router);

// 스택매치는 항상 "우리 회사 공고" 기준으로 계산합니다(홈의 인재 추천과 같은 기준).
// jobId를 지정하면 그 공고, 없으면 가장 최근 등록한 모집중 공고를 씁니다.
// 기준 공고가 없으면 매치율을 계산하지 않습니다(match: null).
async function resolveMatchJob(companyId, jobId) {
  const jobs = await all(
    "SELECT * FROM jobs WHERE company_id = ? AND status = 'open' ORDER BY created_at DESC, id DESC",
    [companyId]
  );
  let job = null;
  const jid = Number(jobId);
  if (jobId && Number.isInteger(jid)) {
    job = jobs.find((j) => j.id === jid)
      || await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jid, companyId]);
  }
  if (!job) job = jobs[0] || null;
  const jobStack = job ? JSON.parse(job.stack_json) : null;
  return {
    matchJob: job ? { id: job.id, title: job.title } : null,
    matchJobs: jobs.map((j) => ({ id: j.id, title: j.title })),
    jobStack,
    // 추천 점수 계산용(홈의 인재 추천과 같은 기준)
    scoreJob: job ? { ...job, stack: jobStack, certs: parseList(job.certs_json), checkFreshProfile: true } : null,
  };
}

function parseList(json) {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}

// 기준 공고가 있으면 홈 '맞춤 인재 추천'과 같은 방식으로 추천 점수·점수 내역을 붙입니다.
function recoFields(scoreJob, t, stack, rating) {
  if (!scoreJob) return { score: null };
  const r = scoreMatch(scoreJob, { ...t, stack, certs: parseList(t.certs_json) }, rating);
  return { score: r.score, breakdown: r.breakdown, reasons: r.reasons };
}

router.get('/', requireAuth, requireRole('company'), async (req, res) => {
  const { q, category, jobId, grade, duty, seeking } = req.query;
  const rows = await all('SELECT * FROM freelancer_profiles');
  const blocked = await excludedTalentSet(req.user.id); // 차단 관계·이 기업을 보지 않을 기업으로 등록한 인재는 검색에서 뺌(개선-018·026)
  let talents = rows.filter(t => !blocked.has(Number(t.user_id))).map(t => ({ ...t, stack: JSON.parse(t.stack_json) }));

  if (q) {
    const needle = String(q).toLowerCase();
    talents = talents.filter(t =>
      t.name.toLowerCase().includes(needle) ||
      t.role_title.toLowerCase().includes(needle) ||
      t.stack.some(s => s.toLowerCase().includes(needle))
    );
  }
  if (category && category !== '전체') {
    talents = talents.filter(t => matchesCategory(t.stack, category));
  }
  if (grade && grade !== '전체') {
    talents = talents.filter(t => t.grade === grade);
  }
  // 업무(직무)는 프리랜서가 자유롭게 입력하므로(예: "DBA / 튜닝 담당"),
  // 정확히 같은 값이 아니라 해당 키워드가 포함되는지로 걸러줍니다.
  if (duty && duty !== '전체') {
    const needle = String(duty).toLowerCase();
    talents = talents.filter(t => String(t.role_title || '').toLowerCase().includes(needle));
  }

  // '지금 프로젝트 찾는 중'만 보기(개선-021)
  if (seeking === '1') {
    talents = talents.filter(t => publicTalent(t).seeking === 1);
  }

  const { matchJob, matchJobs, jobStack, scoreJob } = await resolveMatchJob(req.user.id, jobId);
  const proposalRows = await all('SELECT freelancer_id FROM proposals WHERE company_id = ?', [req.user.id]);
  const proposedIds = new Set(proposalRows.map(p => p.freelancer_id));
  const savedRows = await all('SELECT freelancer_id FROM saved_talents WHERE company_id = ?', [req.user.id]);
  const savedIds = new Set(savedRows.map(s => s.freelancer_id));

  // N+1 방지: 평점을 한 번의 쿼리로 일괄 조회한 뒤 메모리에서 조합합니다.
  const ratingById = await getRatingSummaries(talents.map((t) => t.user_id));
  const doneById = await getKimfreeDoneCounts(talents.map((t) => t.user_id)); // 김프리 완료 건수
  const result = talents.map((t) => {
    const rating = ratingById[t.user_id] || { rating_avg: null, rating_count: 0 };
    return {
      ...publicTalent(t),
      match: jobStack ? computeMatch(jobStack, t.stack) : null,
      ...(jobStack ? stackCounts(jobStack, t.stack) : {}),
      matchedStack: jobStack ? matchedStack(jobStack, t.stack) : [],
      proposed: proposedIds.has(t.user_id),
      saved: savedIds.has(t.user_id),
      kimfree_done: doneById[t.user_id] || 0,
      ...rating,
      ...recoFields(scoreJob, t, t.stack, rating),
    };
  });

  // 기준 공고가 있으면 추천 점수 순(같으면 스택 일치 순), 없으면 스택 일치 순입니다.
  result.sort((a, b) => ((b.score ?? -1) - (a.score ?? -1)) || ((b.match ?? -1) - (a.match ?? -1)));
  res.json({ talents: result, matchJob, matchJobs });
});

// 잡코리아 스타일: 기업이 최근 조회한 인재 목록 ("최근 본 인재")
// '/:userId'보다 먼저 등록해야 'recent-views'가 :userId로 잡히지 않습니다.
router.get('/recent-views', requireAuth, requireRole('company'), async (req, res) => {
  const { matchJob, matchJobs, jobStack } = await resolveMatchJob(req.user.id, req.query.jobId);
  let rows = await all(
    `SELECT f.* FROM freelancer_profiles f
     JOIN (
       SELECT freelancer_id, MAX(created_at) AS viewed_at
       FROM profile_views
       WHERE company_id = ?
       GROUP BY freelancer_id
     ) v ON v.freelancer_id = f.user_id
     ORDER BY v.viewed_at DESC
     LIMIT 10`,
    [req.user.id]
  );
  // 차단 관계인 인재는 최근 본 인재에서도 뺍니다(검색·추천과 같은 기준, 개선-018 보완).
  const blocked = await excludedTalentSet(req.user.id); // 보지 않을 기업 등록(개선-026)도 함께 뺌
  if (blocked.size) rows = rows.filter((t) => !blocked.has(Number(t.user_id)));
  const proposalRows = await all('SELECT freelancer_id FROM proposals WHERE company_id = ?', [req.user.id]);
  const proposedIds = new Set(proposalRows.map(p => p.freelancer_id));
  const savedRows = await all('SELECT freelancer_id FROM saved_talents WHERE company_id = ?', [req.user.id]);
  const savedIds = new Set(savedRows.map(s => s.freelancer_id));
  const ratingById = await getRatingSummaries(rows.map((t) => t.user_id));
  const doneById = await getKimfreeDoneCounts(rows.map((t) => t.user_id)); // 김프리 완료 건수
  res.json({
    matchJob,
    matchJobs,
    talents: rows.map((t) => {
      const stack = JSON.parse(t.stack_json);
      return {
        ...publicTalent(t),
        stack,
        match: jobStack ? computeMatch(jobStack, stack) : null,
        ...(jobStack ? stackCounts(jobStack, stack) : {}),
        matchedStack: jobStack ? matchedStack(jobStack, stack) : [],
        proposed: proposedIds.has(t.user_id),
        saved: savedIds.has(t.user_id),
        kimfree_done: doneById[t.user_id] || 0,
        ...(ratingById[t.user_id] || { rating_avg: null, rating_count: 0 }),
      };
    }),
  });
});

// [기업] 관심 인재 목록
router.get('/saved', requireAuth, requireRole('company'), async (req, res) => {
  const { matchJob, matchJobs, jobStack, scoreJob } = await resolveMatchJob(req.user.id, req.query.jobId);
  let rows = await all(
    `SELECT f.* FROM saved_talents s
     JOIN freelancer_profiles f ON f.user_id = s.freelancer_id
     WHERE s.company_id = ?
     ORDER BY s.created_at DESC, s.id DESC`,
    [req.user.id]
  );
  // 차단 관계인 인재는 관심 인재 목록에서 숨깁니다(저장 기록은 지우지 않아 차단을 풀면 다시 보임).
  const blocked = await excludedTalentSet(req.user.id); // 보지 않을 기업 등록(개선-026)도 함께 뺌
  if (blocked.size) rows = rows.filter((t) => !blocked.has(Number(t.user_id)));
  const proposalRows = await all('SELECT freelancer_id FROM proposals WHERE company_id = ?', [req.user.id]);
  const proposedIds = new Set(proposalRows.map(p => p.freelancer_id));
  const ratingById = await getRatingSummaries(rows.map((t) => t.user_id));
  const doneById = await getKimfreeDoneCounts(rows.map((t) => t.user_id)); // 김프리 완료 건수
  res.json({
    matchJob,
    matchJobs,
    talents: rows.map((t) => {
      const stack = JSON.parse(t.stack_json);
      return {
        ...publicTalent(t),
        stack,
        match: jobStack ? computeMatch(jobStack, stack) : null,
        ...(jobStack ? stackCounts(jobStack, stack) : {}),
        matchedStack: jobStack ? matchedStack(jobStack, stack) : [],
        proposed: proposedIds.has(t.user_id),
        saved: true,
        kimfree_done: doneById[t.user_id] || 0,
        ...(ratingById[t.user_id] || { rating_avg: null, rating_count: 0 }),
        ...recoFields(scoreJob, t, stack, ratingById[t.user_id] || { rating_avg: null, rating_count: 0 }),
      };
    }),
  });
});

// [기업] 관심 인재 등록/해제 토글
router.post('/:userId/save', requireAuth, requireRole('company'), async (req, res) => {
  const freelancerId = Number(req.params.userId);
  if (!Number.isInteger(freelancerId)) return res.status(400).json({ error: '올바르지 않은 사용자 ID입니다.' });
  const t = await get('SELECT user_id FROM freelancer_profiles WHERE user_id = ?', [freelancerId]);
  if (!t) return res.status(404).json({ error: '프로필을 찾을 수 없습니다.' });

  const existing = await get('SELECT id FROM saved_talents WHERE company_id=? AND freelancer_id=?', [req.user.id, freelancerId]);
  if (existing) {
    await run('DELETE FROM saved_talents WHERE id = ?', [existing.id]);
    return res.json({ saved: false });
  }
  await run('INSERT INTO saved_talents (company_id, freelancer_id) VALUES (?,?)', [req.user.id, freelancerId]);
  res.json({ saved: true });
});

router.get('/:userId', requireAuth, requireRole('company'), async (req, res) => {
  const freelancerId = Number(req.params.userId);
  if (!Number.isInteger(freelancerId)) return res.status(400).json({ error: '올바르지 않은 사용자 ID입니다.' });

  const t = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [freelancerId]);
  if (!t || await isBlockedBetween(req.user.id, freelancerId) || await isHiddenFromCompany(req.user.id, freelancerId)) return res.status(404).json({ error: '프로필을 찾을 수 없습니다.' });
  const myProposal = await get('SELECT status FROM proposals WHERE company_id=? AND freelancer_id=? ORDER BY id DESC LIMIT 1', [req.user.id, freelancerId]); // 다시 함께 일하기로 여러 건이면 최근 것
  const proposed = !!myProposal;
  const saved = !!(await get('SELECT id FROM saved_talents WHERE company_id=? AND freelancer_id=?', [req.user.id, freelancerId]));

  // 열람 기록 남기기 + (같은 기업이 최근 6시간 내 이미 봤으면 중복 알림은 생략)
  const lastView = await get(
    'SELECT created_at FROM profile_views WHERE freelancer_id=? AND company_id=? ORDER BY created_at DESC, id DESC LIMIT 1',
    [freelancerId, req.user.id]
  );
  const sixHoursMs = 6 * 60 * 60 * 1000;
  const isRecent = lastView && (Date.now() - new Date(lastView.created_at).getTime()) < sixHoursMs;

  await run('INSERT INTO profile_views (freelancer_id, company_id) VALUES (?,?)', [freelancerId, req.user.id]);
  if (!isRecent) {
    const company = await get('SELECT name FROM companies WHERE user_id = ?', [req.user.id]);
    await addNotification(freelancerId, {
      tag: '열람', title: '프로필을 열람했어요',
      body: `${company ? company.name : '한 기업'}에서 회원님의 프로필을 확인했습니다.`,
      link: 'profileViews',
    });
  }

  const rating = await getRatingSummary(freelancerId);
  const kimfreeHistory = await getKimfreeHistory(freelancerId);
  const resumeOk = (await resumeVisibleSet(req.user.id, [freelancerId])).has(Number(freelancerId));
  const portfolioRows = await all(
    'SELECT * FROM portfolios WHERE freelancer_id = ? ORDER BY created_at DESC, id DESC',
    [freelancerId]
  );

  // 우리 회사와 김프리에서 함께 완료한 프로젝트(최근 5건)와 '다시 함께 일하기' 제안 상태(개선-027)
  const doneWithUs = await all(
    "SELECT id, title, completed_at FROM projects WHERE company_id = ? AND freelancer_id = ? AND status = '완료' ORDER BY completed_at DESC, id DESC LIMIT 5",
    [req.user.id, freelancerId]
  );
  const rehireRows = doneWithUs.length
    ? await all('SELECT rehire_project_id, status FROM proposals WHERE company_id = ? AND freelancer_id = ? AND rehire_project_id IS NOT NULL ORDER BY id DESC', [req.user.id, freelancerId])
    : [];
  const workedWithUs = doneWithUs.map((p) => {
    const r = rehireRows.find((x) => Number(x.rehire_project_id) === Number(p.id));
    return { id: p.id, title: p.title, completed_at: p.completed_at, rehire: r ? r.status : 'none' };
  });

  res.json({
    ...publicTalent(t),
    stack: JSON.parse(t.stack_json),
    certs: JSON.parse(t.certs_json || '[]'),
    education: parseEducation(t.education_json),
    proposed,
    saved,
    // 이 기업의 제안을 프리랜서가 실제로 수락한 경우에만 연락처를 내려줍니다.
    ...contactFields(t, !!(await get("SELECT id FROM proposals WHERE company_id=? AND freelancer_id=? AND status='accepted' LIMIT 1", [req.user.id, freelancerId]))),
    // 경력기술서는 내 공고에 지원했거나 내 제안을 수락한 프리랜서만(연락처 공개 정책과 같은 기준)
    ...(resumeOk
      ? { resume_url: signedFileUrl(t.resume_filename), resume_locked: false }
      : { resume_url: null, resume_original_name: null, resume_locked: !!t.resume_filename }),
    portfolios: sortPortfoliosByPeriod(portfolioRows).map((p) => ({ ...p, stack: JSON.parse(p.stack_json) })),
    // 김프리에서 계약·완료가 확인된 프로젝트(프리랜서가 직접 적는 수행 프로젝트와 따로 보여 줌)
    kimfree_history: kimfreeHistory,
    kimfree_done: kimfreeHistory.length,
    ...rating,
    worked_with_us: workedWithUs,
  });
});

module.exports = router;
