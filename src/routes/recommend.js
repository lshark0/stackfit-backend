const express = require('express');
const { get, all, run } = require('../db');
const { requireAuth, requireRole } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { signedFileUrl, resumeVisibleSet } = require('../fileAccess');
const { recommendTalentsForJob, recommendJobsForProfile } = require('../recommend');
const { publicTalent } = require('../contact');
const { getKimfreeDoneCounts } = require('../kimfreeHistory');
const { blockedIdSet } = require('../blocks');
const { excludedTalentSet } = require('../hiddenCompanies');

const router = express.Router();
wrapAllRoutes(router);

// 홈에서는 추천 목록만 보여주므로 limit으로 더 많이 받을 수 있게 합니다(기본 5, 최대 50).
function parseLimit(v) {
  return Math.min(50, Math.max(1, Number.parseInt(v, 10) || 5));
}

// [프리랜서] 내 프로필 기반 맞춤 프로젝트 추천
router.get('/jobs', requireAuth, requireRole('freelancer'), async (req, res) => {
  const p = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  if (!p) return res.json({ jobs: [] });

  const profile = { ...p, stack: JSON.parse(p.stack_json), certs: JSON.parse(p.certs_json || '[]') };
  const jobs = await recommendJobsForProfile(profile, parseLimit(req.query.limit), await blockedIdSet(req.user.id));
  const hidden = await get('SELECT COUNT(*) AS n FROM job_dismissals WHERE user_id = ?', [req.user.id]);
  res.json({ jobs, dismissedCount: Number(hidden?.n || 0) });
});

// [개선-025] 추천 공고 '관심 없음': 추천에서 숨기고 이유를 남깁니다(이유는 추천 개선 참고용, 기업에는 알리지 않음).
const DISMISS_REASONS = ['stack', 'location', 'rate', 'timing', 'other'];

// 숨긴 추천 모두 다시 보기 — '/jobs/:id/dismiss'보다 먼저 둡니다.
router.delete('/jobs/dismissed', requireAuth, requireRole('freelancer'), async (req, res) => {
  await run('DELETE FROM job_dismissals WHERE user_id = ?', [req.user.id]);
  res.json({ ok: true });
});

router.post('/jobs/:id/dismiss', requireAuth, requireRole('freelancer'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId) || jobId <= 0) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
  const reason = DISMISS_REASONS.includes((req.body || {}).reason) ? req.body.reason : 'other';
  const job = await get('SELECT id FROM jobs WHERE id = ?', [jobId]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });
  const prev = await get('SELECT id FROM job_dismissals WHERE user_id = ? AND job_id = ?', [req.user.id, jobId]);
  if (prev) await run('UPDATE job_dismissals SET reason = ? WHERE id = ?', [reason, prev.id]);
  else await run('INSERT INTO job_dismissals (user_id, job_id, reason) VALUES (?,?,?)', [req.user.id, jobId, reason]);
  res.json({ ok: true });
});

// 되돌리기(한 건)
router.delete('/jobs/:id/dismiss', requireAuth, requireRole('freelancer'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId) || jobId <= 0) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
  await run('DELETE FROM job_dismissals WHERE user_id = ? AND job_id = ?', [req.user.id, jobId]);
  res.json({ ok: true });
});

// [기업] 특정 공고에 맞는 인재 추천. 공고를 지정하지 않으면 가장 최근 등록한 공고 기준.
router.get('/talents', requireAuth, requireRole('company'), async (req, res) => {
  const { jobId } = req.query;

  let job;
  if (jobId) {
    const jid = Number(jobId);
    if (!Number.isInteger(jid)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
    job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [jid, req.user.id]);
    if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });
  } else {
    job = await get(
      "SELECT * FROM jobs WHERE company_id = ? AND status = 'open' ORDER BY created_at DESC, id DESC LIMIT 1",
      [req.user.id]
    );
  }
  if (!job) return res.json({ job: null, jobs: [], talents: [] });
  // 홈에서 다른 공고 기준으로 바꿔 볼 수 있도록 모집 중인 공고 목록도 함께 내려줍니다.
  const openJobs = await all(
    "SELECT id, title FROM jobs WHERE company_id = ? AND status = 'open' ORDER BY created_at DESC, id DESC",
    [req.user.id]
  );

  const target = { ...job, stack: JSON.parse(job.stack_json), certs: JSON.parse(job.certs_json || '[]') };
  const talents = await recommendTalentsForJob(target, parseLimit(req.query.limit), await excludedTalentSet(req.user.id)); // 차단·보지 않을 기업 등록(개선-026) 제외
  const resumeOk = await resumeVisibleSet(req.user.id, talents.map((t) => t.user_id));
  const doneById = await getKimfreeDoneCounts(talents.map((t) => t.user_id)); // 김프리 완료 건수
  res.json({
    job: { id: job.id, title: job.title },
    jobs: openJobs.map((j) => ({ id: j.id, title: j.title })),
    talents: talents.map((t) => ({
      ...publicTalent(t),
      kimfree_done: doneById[t.user_id] || 0,
      // 경력기술서는 내 공고에 지원했거나 내 제안을 수락한 프리랜서만
      resume_url: resumeOk.has(Number(t.user_id)) ? signedFileUrl(t.resume_filename) : null,
    })),
  });
});

module.exports = router;
