const express = require('express');
const { run, get, all } = require('../db');
const { signedFileUrl } = require('../fileAccess');
const { computeMatch, matchedStack, stackCounts } = require('../match');
const { requireAuth, requireRole } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { addNotification, pushTo, notifyAdmins } = require('../notify');
const { publicTalent } = require('../contact');
const { freelancerMissingFields } = require('../profileCheck');
const { pairScore } = require('../recommend');
const { normalizeSource } = require('../contactSource');
const { BLOCKED_MSG, isBlockedBetween } = require('../blocks');
const { markApplicationsViewed } = require('../applicationViews');

const router = express.Router();
wrapAllRoutes(router);

// 지원할 때 함께 보내는 '전할 말'(개선-020): 앞뒤 공백·제어 문자를 정리하고 200자까지만 받습니다. 비면 null.
const APPLY_NOTE_MAX = 200;
function normalizeApplyNote(v) {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s ? s.slice(0, APPLY_NOTE_MAX) : null;
}
// 이 공고 투입 가능일: 'YYYY-MM-DD' 형식의 실제 날짜만 받습니다(형식이 틀리면 null = 미기재).
function normalizeApplyDate(v) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

router.post('/jobs/:id/apply', requireAuth, requireRole('freelancer'), async (req, res) => {
  const jobId = Number(req.params.id);
  const job = await get('SELECT * FROM jobs WHERE id = ?', [jobId]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });

  if (job.status !== 'open') {
    return res.status(400).json({ error: '마감된 공고에는 지원할 수 없어요.' });
  }
  if (job.deadline) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const deadlineDate = new Date(job.deadline + 'T00:00:00');
    if (!Number.isNaN(deadlineDate.getTime()) && deadlineDate < today) {
      return res.status(400).json({ error: '마감된 공고에는 지원할 수 없어요.' });
    }
  }

  const existing = await get('SELECT id FROM applications WHERE job_id=? AND freelancer_id=?', [jobId, req.user.id]);
  if (existing) return res.status(409).json({ error: '이미 지원한 공고입니다.' });
  // 둘 중 한쪽이 상대를 차단했으면 지원할 수 없습니다(개선-018).
  if (await isBlockedBetween(job.company_id, req.user.id)) return res.status(403).json({ error: BLOCKED_MSG, code: 'BLOCKED' });

  // 기업이 지원자를 제대로 판단할 수 있도록, 프로필이 모두 채워져 있어야 지원할 수 있습니다.
  const myProfile = await get('SELECT * FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  const missing = freelancerMissingFields(myProfile);
  if (missing.length) {
    return res.status(400).json({
      error: `지원하려면 프로필을 먼저 완성해주세요. (${missing.join(', ')})`,
      code: 'PROFILE_INCOMPLETE',
      missing,
    });
  }

  const body = req.body || {};
  if (String(body.note == null ? '' : body.note).trim().length > APPLY_NOTE_MAX) {
    return res.status(400).json({ error: `전할 말은 ${APPLY_NOTE_MAX}자 이내로 적어주세요.` });
  }
  await run('INSERT INTO applications (job_id, freelancer_id, match_score, source, note, available_from) VALUES (?,?,?,?,?,?)',
    [jobId, req.user.id, pairScore(job, myProfile), normalizeSource(body.source),
      normalizeApplyNote(body.note), normalizeApplyDate(body.availableFrom)]);

  const profile = await get('SELECT name FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  await addNotification(job.company_id, {
    tag: '지원', title: '새 지원자가 있어요',
    body: `${profile.name}님이 "${job.title}" 공고에 지원했습니다.`,
    link: `applicants:${job.id}`,
  });
  pushTo(job.company_id, {
    kind: 'applicant',
    title: '🙋 새 지원자 도착',
    body: `${profile.name}님이 "${job.title}" 공고에 지원했어요.`,
    tag: `applicant-${job.id}`,
    link: `applicants:${job.id}`,
  });
  await addNotification(req.user.id, {
    tag: '지원', title: '지원이 접수되었어요',
    body: `"${job.title}" 공고에 지원이 완료됐습니다.`,
    link: 'myApplications',
  });
  // 관리자가 대신 만든 기업 계정이 아직 연결 전이면, 기업이 지원을 볼 수 없으므로 관리자에게 연결 안내를 부탁합니다.
  const owner = await get('SELECT claim_pending FROM users WHERE id = ?', [job.company_id]);
  if (owner && Number(owner.claim_pending) === 1) {
    notifyAdmins({
      title: '대리 등록 공고에 지원이 왔어요',
      body: `"${job.title}" · 기업 계정 연결 전이에요. 담당자에게 계정 연결 링크만 보내주세요(지원자 선별·연결은 기업이 직접 해요).`,
      link: 'adminProxyJobs', tag: `proxy-apply-${job.id}`,
    });
  }

  res.status(201).json({ applied: true });
});

// 지원 취소 (검토중 상태일 때만 가능 — 이미 합격/불합격 처리된 지원은 취소 불가)
router.delete('/jobs/:id/apply', requireAuth, requireRole('freelancer'), async (req, res) => {
  const jobId = Number(req.params.id);
  const application = await get('SELECT * FROM applications WHERE job_id=? AND freelancer_id=?', [jobId, req.user.id]);
  if (!application) return res.status(404).json({ error: '지원 내역을 찾을 수 없습니다.' });
  if (application.status !== 'submitted') {
    return res.status(400).json({ error: '이미 처리된 지원은 취소할 수 없어요.' });
  }
  await run('DELETE FROM applications WHERE id = ?', [application.id]);
  res.json({ applied: false });
});

// 합격 처리는 됐는데(지원 상태 accepted) 어떤 이유로든 프로젝트가 만들어지지 않았거나
// 사라진 경우를 그 자리에서 복구합니다. 정상 흐름에서는 수락 시점에 항상 함께 생성되므로
// 평소엔 아무 일도 하지 않는, 데이터 정합성을 지키기 위한 보험 성격의 점검입니다.
// 완료된 프로젝트가 이미 있어도(재계약 전까지는) 새로 만들지 않도록, '있으면 그만'으로
// 판단합니다 — 완료 여부로 걸러내면 완료된 건마다 화면을 열 때마다 중복 생성됩니다.
// 복구했거나 이미 있던 프로젝트를 반환해, 호출한 쪽에서 현재 계약 진행 단계를 함께 알 수 있게 합니다.
async function ensureAcceptedProject(job, freelancerId) {
  let project = await get(
    'SELECT * FROM projects WHERE job_id=? AND freelancer_id=? ORDER BY id DESC LIMIT 1',
    [job.id, freelancerId]
  );
  if (!project) {
    await run(
      'INSERT INTO projects (job_id, company_id, freelancer_id, title, rate, period, status, stage) VALUES (?,?,?,?,?,?,?,?)',
      [job.id, job.company_id, freelancerId, job.title, job.rate, job.period, '진행중', 1]
    );
    project = { status: '진행중', stage: 1, company_agreed: 0, freelancer_agreed: 0 };
  }
  return project;
}

router.get('/me/applications', requireAuth, requireRole('freelancer'), async (req, res) => {
  const rows = await all(
    `SELECT a.id AS application_id, a.status AS application_status, a.created_at,
            a.note AS apply_note, a.available_from AS apply_available_from, a.viewed_at AS company_viewed_at,
            a.reject_reason, a.reject_invite, j.*, c.name AS org
     FROM applications a
     JOIN jobs j ON j.id = a.job_id
     LEFT JOIN companies c ON c.user_id = j.company_id
     WHERE a.freelancer_id = ? ORDER BY a.created_at DESC, a.id DESC`,
    [req.user.id]
  );
  // 합격한 지원 건은 연결된 프로젝트가 지금 어느 단계인지 함께 내려줘서,
  // "내 지원 현황"에서도 실제 진행 상황에 맞는 안내를 보여줄 수 있게 합니다.
  const projectStateById = {};
  for (const r of rows) {
    if (r.application_status === 'accepted') {
      const project = await ensureAcceptedProject(r, req.user.id);
      projectStateById[r.application_id] = { status: project.status, stage: project.stage };
    }
  }
  const p = await get('SELECT stack_json FROM freelancer_profiles WHERE user_id = ?', [req.user.id]);
  const profileStack = p ? JSON.parse(p.stack_json) : [];
  res.json({
    applications: rows.map(r => ({
      ...r,
      status: r.application_status,
      stack: JSON.parse(r.stack_json),
      matchedStack: matchedStack(JSON.parse(r.stack_json), profileStack),
      projectState: projectStateById[r.application_id] || null,
    })),
  });
});

// [기업] 내 모든 공고의 지원자를 한 번에 봅니다(홈 대시보드의 '지원자' 수치와 같은 범위).
router.get('/company/applicants', requireAuth, requireRole('company'), async (req, res) => {
  const rows = await all(
    `SELECT a.id AS application_id, a.status, a.created_at AS applied_at, a.freelancer_id,
            a.note AS apply_note, a.available_from AS apply_available_from, a.viewed_at,
            j.id AS job_id, j.title AS job_title, j.stack_json AS job_stack_json, f.*
     FROM applications a
     JOIN jobs j ON j.id = a.job_id
     LEFT JOIN freelancer_profiles f ON f.user_id = a.freelancer_id
     WHERE j.company_id = ?
     ORDER BY a.created_at DESC, a.id DESC`,
    [req.user.id]
  );
  // 처음 확인한 지원서는 확인 시각을 남기고 프리랜서에게 알립니다(개선-022). 화면에는 'NEW'로 표시.
  const firstViewed = new Set(await markApplicationsViewed(req.user.id, rows));
  res.json({
    applicants: rows.map((r) => {
      const stack = r.stack_json ? JSON.parse(r.stack_json) : [];
      // eslint-disable-next-line no-unused-vars
      const { job_stack_json, ...rest } = r;
      return {
        ...publicTalent(rest),
        user_id: r.user_id ?? r.freelancer_id,
        name: r.name || '(탈퇴한 회원)',
        role_title: r.role_title || '',
        rate: r.rate || '',
        stack,
        match: computeMatch(JSON.parse(r.job_stack_json), stack),
        ...stackCounts(JSON.parse(r.job_stack_json), stack),
        isNew: firstViewed.has(r.application_id),
      };
    }),
  });
});

router.get('/jobs/:id/applicants', requireAuth, requireRole('company'), async (req, res) => {
  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [req.params.id, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });
  const jobStack = JSON.parse(job.stack_json);
  const rows = await all(
    `SELECT a.id AS application_id, a.status, a.created_at, a.freelancer_id,
            a.note AS apply_note, a.available_from AS apply_available_from, a.viewed_at,
            a.reject_reason, a.reject_invite, f.*
     FROM applications a LEFT JOIN freelancer_profiles f ON f.user_id = a.freelancer_id
     WHERE a.job_id = ? ORDER BY a.created_at DESC`,
    [req.params.id]
  );
  // 처음 확인한 지원서는 확인 시각을 남기고 프리랜서에게 알립니다(개선-022). 화면에는 'NEW'로 표시.
  const firstViewed = new Set(await markApplicationsViewed(
    req.user.id,
    rows.map(r => ({ ...r, job_id: job.id, job_title: job.title }))
  ));
  // 수락 취소는 계약서에 양측 모두 동의하기 전(stage 1, 미동의)까지만 가능합니다.
  // 이미 계약이 진행된 뒤에는 취소 버튼을 보여줘도 눌러보면 실패하므로, 여기서 미리 판단해 내려줍니다.
  const canCancelById = {};
  for (const r of rows) {
    if (r.status !== 'accepted') continue;
    const project = await ensureAcceptedProject(job, r.freelancer_id);
    canCancelById[r.freelancer_id] = project.stage === 1 && !project.company_agreed && !project.freelancer_agreed;
  }
  res.json({
    job: { id: job.id, title: job.title },
    rejectReasons: REJECT_REASONS,
    applicants: rows.map(r => {
      const stack = r.stack_json ? JSON.parse(r.stack_json) : [];
      return {
        ...publicTalent(r),
        user_id: r.user_id ?? r.freelancer_id,
        name: r.name || '(탈퇴한 회원)',
        role_title: r.role_title || '',
        rate: r.rate || '',
        stack,
        match: computeMatch(jobStack, stack),
        ...stackCounts(jobStack, stack),
        resume_url: signedFileUrl(r.resume_filename),
        canCancelAcceptance: r.status === 'accepted' ? !!canCancelById[r.freelancer_id] : false,
        isNew: firstViewed.has(r.application_id),
      };
    }),
  });
});

// 불합격 사유(개선-030) — 기업이 원할 때만 고르고, 지원자에게 그대로 전달됩니다.
// 직접 입력은 받지 않습니다(연락처·부적절한 표현이 전달되지 않도록 정해진 문장만).
const REASON_FILLED = '모집 인원이 모두 찼어요'; // 모집 마감 때 한 번에 안내할 사유(개선-031)
const REJECT_REASONS = [
  '필요한 기술·경력과 조금 달라요',
  '투입 가능 시기가 맞지 않아요',
  '단가 조건이 맞지 않아요',
  '근무지·근무형태가 맞지 않아요',
  REASON_FILLED,
  '프로젝트가 취소되거나 미뤄졌어요',
];

// 요청 본문의 불합격 사유를 확인합니다. 사유는 선택이라 비어 있으면 null, 목록에 없는 값이면 false를 돌려줍니다.
function readReject(body) {
  const { rejectReason, rejectInvite } = body || {};
  const empty = rejectReason === undefined || rejectReason === null || rejectReason === '';
  if (!empty && !REJECT_REASONS.includes(rejectReason)) return false;
  return { reason: empty ? null : rejectReason, invite: rejectInvite === true };
}

// 지원 수락/거절 확정 처리(검토중 → 합격/불합격) 공통 로직.
// 단일 처리(PATCH)와 일괄 처리(bulk) 라우트가 함께 사용합니다.
// reject: 불합격일 때만 쓰는 { reason, invite }. 합격·되돌리기에서는 남아 있던 사유를 지웁니다.
async function applyDecision(job, application, status, reject = null) {
  const rejected = status === 'rejected' && reject ? reject : { reason: null, invite: false };
  await run('UPDATE applications SET status = ?, reject_reason = ?, reject_invite = ? WHERE id = ?', [
    status, rejected.reason, rejected.invite ? 1 : 0, application.id,
  ]);

  // 거절을 취소해 '검토중'으로 되돌린 경우에는 지원자에게 결과 알림을 보내지 않습니다.
  if (status === 'submitted') return;

  const resultTitle = status === 'accepted' ? '합격했어요!' : '지원 결과가 도착했어요';
  const resultBody = status === 'accepted'
    ? `"${job.title}" 공고에 합격하셨습니다. 프로젝트가 생성됐어요.`
    : `"${job.title}" 공고에는 아쉽게도 채용이 어려워요.`
      + (rejected.reason ? ` (사유: ${rejected.reason})` : '')
      + (rejected.invite ? ' 기업이 다음 프로젝트 때 다시 지원해 달라고 전했어요.' : '');
  const resultLink = status === 'accepted' ? 'projects' : 'myApplications';
  await addNotification(application.freelancer_id, {
    tag: status === 'accepted' ? '합격' : '지원결과',
    title: resultTitle,
    body: resultBody,
    link: resultLink,
  });
  pushTo(application.freelancer_id, {
    kind: 'result',
    title: status === 'accepted' ? '🎉 합격 소식이 도착했어요' : '📢 지원 결과 도착',
    body: resultBody,
    tag: `result-${job.id}`,
    link: resultLink,
  });

  if (status === 'accepted') {
    // 같은 공고·같은 사람이라도 이전 계약이 이미 '완료'됐다면 재계약이므로 새 프로젝트를 만듭니다.
    // (진행 중인 프로젝트가 있을 때만 중복 생성을 막습니다.)
    const activeProject = await get(
      "SELECT id FROM projects WHERE job_id=? AND freelancer_id=? AND status != '완료'",
      [job.id, application.freelancer_id]
    );
    if (!activeProject) {
      await run(
        'INSERT INTO projects (job_id, company_id, freelancer_id, title, rate, period, status, stage) VALUES (?,?,?,?,?,?,?,?)',
        [job.id, job.company_id, application.freelancer_id, job.title, job.rate, job.period, '진행중', 1]
      );
    }
  }
}

// 아직 결과를 정하지 않은(검토중) 지원자 (기업 전용, 개선-031) — 모집을 마감할 때 결과를 함께 알릴지 묻는 데 씁니다.
// 지원자 목록 API와 달리 지원서를 '확인'한 것으로 기록하지 않습니다. unviewed: 아직 열어 보지 않은 지원서 수.
router.get('/jobs/:id/pending-applicants', requireAuth, requireRole('company'), async (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ error: '올바르지 않은 공고 ID입니다.' });
  const job = await get('SELECT id FROM jobs WHERE id = ? AND company_id = ?', [jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });
  const rows = await all("SELECT id, viewed_at FROM applications WHERE job_id = ? AND status = 'submitted' ORDER BY id", [job.id]);
  res.json({ ids: rows.map(r => r.id), unviewed: rows.filter(r => !r.viewed_at).length, rejectReason: REASON_FILLED });
});

// 잡코리아 스타일: 지원자 일괄 처리 — 검토중인 여러 명을 한 번에 합격/불합격 처리합니다.
// 이미 합격/불합격/취소 등으로 처리된 건은 건너뛰고(스킵 사유를 함께 반환), 검토중인 건만 반영합니다.
// '/:applicationId' 라우트보다 먼저 등록해야 'bulk'가 :applicationId로 잡히지 않습니다.
router.patch('/jobs/:jobId/applicants/bulk', requireAuth, requireRole('company'), async (req, res) => {
  const { applicationIds, status } = req.body || {};
  if (!['accepted', 'rejected'].includes(status)) {
    return res.status(400).json({ error: "status는 'accepted' 또는 'rejected'여야 합니다." });
  }
  if (!Array.isArray(applicationIds) || !applicationIds.length) {
    return res.status(400).json({ error: '처리할 지원자를 선택해주세요.' });
  }
  const reject = readReject(req.body);
  if (reject === false) return res.status(400).json({ error: '불합격 사유를 목록에서 골라주세요.' });
  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [req.params.jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });

  let updated = 0;
  const skipped = [];
  for (const id of applicationIds) {
    const application = await get('SELECT * FROM applications WHERE id = ? AND job_id = ?', [id, job.id]);
    if (!application) { skipped.push({ id, reason: '지원 내역을 찾을 수 없음' }); continue; }
    if (application.status !== 'submitted') { skipped.push({ id, reason: '이미 처리됨' }); continue; }
    await applyDecision(job, application, status, reject);
    updated++;
  }
  res.json({ status, updated, skipped });
});

// 지원 수락/거절 (기업 전용, 본인 공고에 한함). 수락 시 프로젝트를 자동 생성합니다.
router.patch('/jobs/:jobId/applicants/:applicationId', requireAuth, requireRole('company'), async (req, res) => {
  const { status } = req.body || {};
  // submitted = 거절 취소(검토중으로 되돌리기)
  if (!['accepted', 'rejected', 'submitted'].includes(status)) {
    return res.status(400).json({ error: "status는 'accepted', 'rejected', 'submitted' 중 하나여야 합니다." });
  }
  const reject = readReject(req.body);
  if (reject === false) return res.status(400).json({ error: '불합격 사유를 목록에서 골라주세요.' });
  const job = await get('SELECT * FROM jobs WHERE id = ? AND company_id = ?', [req.params.jobId, req.user.id]);
  if (!job) return res.status(404).json({ error: '공고를 찾을 수 없습니다.' });

  const application = await get('SELECT * FROM applications WHERE id = ? AND job_id = ?', [req.params.applicationId, job.id]);
  if (!application) return res.status(404).json({ error: '지원 내역을 찾을 수 없습니다.' });
  if (application.status === status) {
    return res.status(400).json({ error: '이미 같은 상태예요.' });
  }

  // 수락 취소 — 계약이 아직 시작되지 않았을 때(계약서에 양측 모두 동의하기 전)만 되돌릴 수 있고,
  // 되돌릴 때 만들어졌던 프로젝트도 함께 정리합니다. 이미 계약이 진행 중이면 프로젝트 관리에서 다뤄야 합니다.
  if (application.status === 'accepted') {
    if (status !== 'submitted') {
      return res.status(400).json({ error: '합격을 취소한 뒤에 다시 시도해주세요.' });
    }
    const project = await get(
      "SELECT * FROM projects WHERE job_id=? AND freelancer_id=? AND status != '완료' ORDER BY id DESC LIMIT 1",
      [job.id, application.freelancer_id]
    );
    if (project && (project.stage !== 1 || project.company_agreed || project.freelancer_agreed)) {
      return res.status(400).json({ error: '이미 계약이 진행되고 있어 합격을 취소할 수 없어요.' });
    }
    if (project) {
      await run('DELETE FROM projects WHERE id = ?', [project.id]);
    }
    await run('UPDATE applications SET status = ? WHERE id = ?', [status, application.id]);
    await addNotification(application.freelancer_id, {
      tag: '지원결과', title: '합격이 취소됐어요',
      body: `"${job.title}" 공고의 합격 결정이 취소돼 다시 검토 중이에요.`,
      link: 'myApplications',
    });
    pushTo(application.freelancer_id, {
      kind: 'result', title: '합격이 취소됐어요',
      body: `"${job.title}" 공고의 합격 결정이 취소돼 다시 검토 중이에요.`,
      tag: `result-${job.id}`, link: 'myApplications',
    });
    return res.json({ status });
  }

  await applyDecision(job, application, status, reject);
  // jobOpen: 합격 뒤 화면에서 '모집을 마감할까요?'를 물을지 정하는 데 씁니다.
  res.json({ status, jobOpen: job.status === 'open' });
});

module.exports = router;
