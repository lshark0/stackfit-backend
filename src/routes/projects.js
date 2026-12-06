const express = require('express');
const { run, get, all } = require('../db');
const { requireAuth } = require('../middleware/requireAuth');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const crypto = require('crypto');
const { addNotification, pushTo } = require('../notify');
const { signedFileUrl } = require('../fileAccess');
const { EXT_LABEL, extOf, createDocUpload, isValidDocument, fixFilenameEncoding } = require('../docUpload');
const { criteriaFor, REVEAL_DAYS } = require('../reviewCriteria');
const { revealCutoff } = require('../ratings');
const { estimateEndDate, isValidYmd, todayKst } = require('../projectEndAlerts');

const upload = createDocUpload();

const { stopSeekingOnContract } = require('../seeking');
const router = express.Router();
wrapAllRoutes(router);

const parseJson = (v, fb) => { try { const x = JSON.parse(v || ''); return x == null ? fb : x; } catch (e) { return fb; } };
// 화면에 보여 줄 평가 한 건(항목별 점수에 항목 이름을 붙여서)
function reviewOut(r, revieweeRole) {
  const scores = parseJson(r.scores_json, {});
  return {
    rating: Number(r.rating),
    comment: r.comment,
    scores: criteriaFor(revieweeRole).criteria.filter((c) => scores[c.key]).map((c) => ({ label: c.label, score: Number(scores[c.key]) })),
    again: r.again == null ? null : Number(r.again) === 1,
    tags: parseJson(r.tags_json, []),
  };
}

// 각 프로젝트에 내가 이미 리뷰를 남겼는지, 그리고 상대방이 나에게 남긴 평가도 함께 내려줍니다.
// 프로젝트 수만큼 쿼리를 반복하지 않도록, 관련된 리뷰를 한 번에 가져와 메모리에서 매칭합니다.
async function attachReviews(rows, userId) {
  const projectIds = rows.map((p) => p.id);
  let allReviews = [];
  let mySurveys = [];
  if (projectIds.length) {
    const placeholders = projectIds.map(() => '?').join(',');
    allReviews = await all(`SELECT * FROM reviews WHERE project_id IN (${placeholders})`, projectIds);
    mySurveys = await all(`SELECT project_id FROM contract_surveys WHERE user_id = ? AND project_id IN (${placeholders})`, [userId, ...projectIds]);
  }
  const surveyed = new Set(mySurveys.map((s) => s.project_id));
  const cutoff = revealCutoff();
  return rows.map((p) => {
    const mine = allReviews.find((r) => r.project_id === p.id && r.reviewer_id === userId);
    const receivedRaw = allReviews.find((r) => r.project_id === p.id && r.reviewee_id === userId);
    // 블라인드 상호 평가: 내가 평가했거나 14일이 지나야 받은 평가 내용을 보여 줍니다.
    const revealed = receivedRaw && (mine || String(receivedRaw.created_at).replace('T', ' ').slice(0, 19) <= cutoff);
    const received = revealed ? receivedRaw : null;
    const { contract_data, ...rest } = p; // 파일 내용 자체는 목록에 담지 않습니다.
    return {
      ...rest,
      contract_url: signedFileUrl(p.contract_filename),
      myReview: mine ? { rating: mine.rating } : null,
      receivedReview: received ? reviewOut(received, p.company_id === received.reviewee_id ? 'company' : 'freelancer') : null,
      receivedHidden: !!(receivedRaw && !received), // 상대가 평가를 남겼지만 내가 아직 평가하지 않아 가려진 상태
      mySurveyDone: surveyed.has(p.id),
    };
  });
}

// 기업이 완료 프로젝트 카드에서 '다시 함께 일하기' 제안을 보낼 수 있는지와, 보냈다면 그 상태를 붙입니다.
//  rehire: { status: 'none' | 'sent' | 'accepted' | 'declined', acceptsProposals }
async function attachRehire(projects, user) {
  if (user.role !== 'company') return projects;
  const done = projects.filter((p) => p.status === '완료');
  if (!done.length) return projects;
  const ph = done.map(() => '?').join(',');
  const sent = await all(
    `SELECT rehire_project_id, status FROM proposals WHERE company_id = ? AND rehire_project_id IN (${ph})`,
    [user.id, ...done.map((p) => p.id)]
  );
  const fIds = [...new Set(done.map((p) => p.freelancer_id))];
  const fph = fIds.map(() => '?').join(',');
  const profiles = await all(`SELECT user_id, accept_proposals FROM freelancer_profiles WHERE user_id IN (${fph})`, fIds);
  const accepts = Object.fromEntries(profiles.map((f) => [f.user_id, Number(f.accept_proposals ?? 1) === 1]));
  return projects.map((p) => {
    if (p.status !== '완료') return p;
    const mine = sent.find((x) => x.rehire_project_id === p.id);
    return { ...p, rehire: { status: mine ? mine.status : 'none', acceptsProposals: accepts[p.freelancer_id] !== false } };
  });
}

// 합격 처리는 됐는데(지원 상태 accepted) 어떤 이유로든 프로젝트가 만들어지지 않았거나
// 사라진 경우를 이 화면에서도 복구합니다 (지원자 관리·내 지원 현황과 동일한 안전장치).
// 정상 흐름에서는 수락 시점에 항상 함께 생성되므로 평소엔 아무 일도 하지 않습니다.
// 완료된 프로젝트가 이미 있어도 '있으면 그만'으로 판단합니다 — 완료 여부로 걸러내면
// 완료된 건마다 이 화면을 열 때마다 중복 생성됩니다.
async function repairMissingAcceptedProjects(userId, role) {
  const col = role === 'freelancer' ? 'a.freelancer_id' : 'j.company_id';
  const rows = await all(
    `SELECT a.freelancer_id, j.id AS job_id, j.company_id, j.title, j.rate, j.period
     FROM applications a JOIN jobs j ON j.id = a.job_id
     WHERE a.status = 'accepted' AND ${col} = ?`,
    [userId]
  );
  for (const r of rows) {
    const existingProject = await get(
      'SELECT id FROM projects WHERE job_id=? AND freelancer_id=?',
      [r.job_id, r.freelancer_id]
    );
    if (!existingProject) {
      await run(
        'INSERT INTO projects (job_id, company_id, freelancer_id, title, rate, period, status, stage) VALUES (?,?,?,?,?,?,?,?)',
        [r.job_id, r.company_id, r.freelancer_id, r.title, r.rate, r.period, '진행중', 1]
      );
    }
  }
}

router.get('/', requireAuth, async (req, res) => {
  const col = req.user.role === 'freelancer' ? 'freelancer_id' : 'company_id';
  await repairMissingAcceptedProjects(req.user.id, req.user.role);
  // 진행 중인 프로젝트를 항상 위에 보여줍니다 (완료된 건에 새 계약이 묻히지 않도록).
  // 내가 보관함으로 옮겼거나 삭제한 완료 프로젝트는 여기서 빠집니다.
  const rows = await all(
    `SELECT * FROM projects WHERE ${col} = ?
       AND id NOT IN (SELECT project_id FROM archived_projects WHERE user_id = ?)
       AND id NOT IN (SELECT project_id FROM deleted_projects WHERE user_id = ?)
     ORDER BY (CASE WHEN status = '완료' THEN 1 ELSE 0 END), created_at DESC, id DESC`,
    [req.user.id, req.user.id, req.user.id]
  );
  res.json({ projects: await attachRehire(await attachReviews(rows, req.user.id), req.user) });
});

// 내가 보관함으로 옮긴 완료 프로젝트 목록 (다른 사람의 목록·평점에는 영향 없음)
router.get('/archived', requireAuth, async (req, res) => {
  const col = req.user.role === 'freelancer' ? 'freelancer_id' : 'company_id';
  const rows = await all(
    `SELECT * FROM projects WHERE ${col} = ?
       AND id IN (SELECT project_id FROM archived_projects WHERE user_id = ?)
       AND id NOT IN (SELECT project_id FROM deleted_projects WHERE user_id = ?)
     ORDER BY completed_at DESC, id DESC`,
    [req.user.id, req.user.id, req.user.id]
  );
  res.json({ projects: await attachRehire(await attachReviews(rows, req.user.id), req.user) });
});

// 완료된 프로젝트를 보관함으로 이동 (나에게만 적용되며, 프로젝트 자체는 지워지지 않습니다)
router.post('/:id/archive', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (project.status !== '완료') {
    return res.status(400).json({ error: '완료된 프로젝트만 보관할 수 있어요.' });
  }
  const existing = await get('SELECT id FROM archived_projects WHERE user_id=? AND project_id=?', [req.user.id, project.id]);
  if (!existing) {
    await run('INSERT INTO archived_projects (user_id, project_id) VALUES (?,?)', [req.user.id, project.id]);
  }
  res.json({ ok: true });
});

// 보관함에서 진행 목록으로 복원
router.post('/:id/unarchive', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  await run('DELETE FROM archived_projects WHERE user_id=? AND project_id=?', [req.user.id, project.id]);
  res.json({ ok: true });
});

// 완료된 프로젝트를 삭제 — 직접 삭제한 사람의 화면(진행 목록·보관함)에서만 사라집니다.
// 프로젝트 레코드 자체는 지우지 않으므로 계약 상대방의 목록과 서로 남긴 리뷰·평점에는 영향이 없어요.
router.delete('/:id', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (project.status !== '완료') {
    return res.status(400).json({ error: '완료된 프로젝트만 삭제할 수 있어요.' });
  }
  await run('DELETE FROM archived_projects WHERE user_id=? AND project_id=?', [req.user.id, project.id]);
  const existing = await get('SELECT id FROM deleted_projects WHERE user_id=? AND project_id=?', [req.user.id, project.id]);
  if (!existing) {
    await run('INSERT INTO deleted_projects (user_id, project_id) VALUES (?,?)', [req.user.id, project.id]);
  }
  res.json({ ok: true });
});

// 진행 단계는 3단계입니다: 1) 계약 체결  2) 프로젝트 진행  3) 프로젝트 완료
// 각 단계는 정해진 쪽만 진행시킬 수 있어, 한쪽이 임의로 전체를 넘길 수 없습니다.
async function loadMyProject(req, res) {
  const col = req.user.role === 'freelancer' ? 'freelancer_id' : 'company_id';
  const project = await get(`SELECT * FROM projects WHERE id = ? AND ${col} = ?`, [req.params.id, req.user.id]);
  if (!project) {
    res.status(404).json({ error: '프로젝트를 찾을 수 없습니다.' });
    return null;
  }
  return project;
}

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// 프로젝트 관련 알림은 누르면 '프로젝트 관리' 화면으로 이동합니다.
async function notify(userId, tag, title, body) {
  await addNotification(userId, { tag, title, body, link: 'projects' });
  pushTo(userId, { kind: 'result', title, body, tag: 'project', link: 'projects' });
}

// [1단계] 계약 조건에 동의 — 기업과 프리랜서가 각자 눌러야 하며, 둘 다 동의해야 다음 단계로 넘어갑니다.
// [1단계 준비] 계약서 첨부 — 기업만 가능하며, 계약 체결 전에만 올리거나 교체할 수 있습니다.
router.post('/:id/contract', requireAuth, (req, res) => {
  upload.single('contract')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || '업로드에 실패했어요.' });
    if (!req.file) return res.status(400).json({ error: '파일이 첨부되지 않았어요.' });

    const project = await loadMyProject(req, res);
    if (!project) return;
    if (req.user.id !== project.company_id) {
      return res.status(403).json({ error: '계약서는 기업만 첨부할 수 있어요.' });
    }
    if (project.stage !== 1) {
      return res.status(400).json({ error: '이미 계약이 체결되어 계약서를 변경할 수 없어요.' });
    }

    const ext = extOf(req.file.originalname);
    if (!isValidDocument(req.file.buffer, ext)) {
      return res.status(400).json({ error: `올바른 ${EXT_LABEL} 파일이 아니에요.` });
    }

    const originalName = fixFilenameEncoding(req.file.originalname);
    const filename = `contract_${crypto.randomBytes(12).toString('hex')}${ext}`;
    // 계약서가 바뀌면 기존 동의는 무효가 되므로 양측 동의를 초기화합니다.
    await run(
      'UPDATE projects SET contract_filename=?, contract_original_name=?, contract_data=?, company_agreed=0, freelancer_agreed=0 WHERE id=?',
      [filename, originalName.slice(0, 200), req.file.buffer, project.id]
    );
    await notify(project.freelancer_id, '계약', '계약서가 도착했어요',
      `"${project.title}" 계약서를 확인하고 동의해주세요.`);

    res.status(201).json({
      contract_url: signedFileUrl(filename),
      contract_original_name: originalName,
    });
  });
});

router.post('/:id/agree', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (project.stage !== 1) return res.status(400).json({ error: '이미 계약이 체결된 프로젝트예요.' });

  // 계약서 없이는 어느 쪽도 동의할 수 없습니다.
  if (!project.contract_filename) {
    return res.status(400).json({
      error: req.user.id === project.company_id
        ? '계약서를 먼저 첨부해주세요.'
        : '기업이 계약서를 첨부하면 동의할 수 있어요.',
      code: 'CONTRACT_REQUIRED',
    });
  }

  const isCompany = req.user.id === project.company_id;
  const myCol = isCompany ? 'company_agreed' : 'freelancer_agreed';
  if (project[myCol]) return res.json(project); // 이미 동의함 (중복 클릭)

  await run(`UPDATE projects SET ${myCol} = 1 WHERE id = ?`, [project.id]);
  const updated = await get('SELECT * FROM projects WHERE id = ?', [project.id]);

  const counterpartId = isCompany ? project.freelancer_id : project.company_id;
  if (updated.company_agreed && updated.freelancer_agreed) {
    // 양측 동의 완료 → 프로젝트 진행 단계로 (체결 시각 기록)
    const signedAt = nowStr();
    // 기간 문구를 읽을 수 있으면 종료 예정일을 자동으로 채웁니다(기업이 프로젝트 관리에서 바꿀 수 있음, 개선-009).
    const endDate = updated.end_date || estimateEndDate(updated.period, todayKst()); // 시작일은 한국 날짜 기준
    await run('UPDATE projects SET stage = 2, contracted_at = ?, end_date = ? WHERE id = ?', [signedAt, endDate, project.id]);
    await stopSeekingOnContract(project.freelancer_id); // 계약 체결되면 '찾는 중' 표시 자동 끄기(개선-021)
    await notify(counterpartId, '계약', '계약이 체결됐어요', `"${project.title}" 프로젝트가 시작됩니다.`);
    await notify(req.user.id, '계약', '계약이 체결됐어요', `"${project.title}" 프로젝트가 시작됩니다.`);
  } else {
    await notify(counterpartId, '계약', '계약 동의 요청', `"${project.title}" 계약 조건에 상대방이 동의했어요. 확인해주세요.`);
  }
  res.json(await get('SELECT * FROM projects WHERE id = ?', [project.id]));
});

// 종료 예정일 정하기·바꾸기(개선-009) — 기업·프리랜서 모두, 계약 체결 후 진행 중인 프로젝트에서만.
// 종료 14일 전에 기업에게 '기간 연장·후속 인력' 알림을 한 번 보내며, 날짜를 바꾸면 새 날짜 기준으로 다시 알립니다.
// 한쪽이 날짜를 바꾸면 상대방에게 알림을 보냅니다. 빈 값이면 종료 예정일을 지웁니다.
router.post('/:id/end-date', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (project.status !== '진행중' || project.stage !== 2) return res.status(400).json({ error: '계약 체결 후 진행 중인 프로젝트만 종료 예정일을 바꿀 수 있어요.' });
  const raw = String((req.body || {}).endDate ?? '').trim();
  if (raw && !isValidYmd(raw)) return res.status(400).json({ error: '날짜를 다시 확인해주세요.' });
  const endDate = raw || null;
  if (endDate !== (project.end_date || null)) {
    await run('UPDATE projects SET end_date = ?, end_alert_at = NULL, next_reco_alert_at = NULL WHERE id = ?', [endDate, project.id]);
    const isCompany = req.user.id === project.company_id;
    const counterpartId = isCompany ? project.freelancer_id : project.company_id;
    const who = isCompany ? '기업이' : '프리랜서가';
    const [, m, d] = (endDate || '').split('-').map(Number);
    const body = endDate
      ? `"${project.title}" 종료 예정일을 ${who} ${m}월 ${d}일로 ${project.end_date ? '바꿨어요' : '정했어요'}.`
      : `"${project.title}" 종료 예정일을 ${who} 지웠어요.`;
    if (counterpartId) await notify(counterpartId, '종료일', '종료 예정일이 바뀌었어요', body);
  }
  res.json(await get('SELECT id, end_date FROM projects WHERE id = ?', [project.id]));
});

// 계약 체결 후 이용 경험 설문(기업·프리랜서 각 1회): 이전에 쓰던 방식과 걸리던 기간, 재이용 의향.
// 관리자 성과 지표에서 '김프리에서 걸린 기간'과 '기존 방식으로 걸리던 기간'을 같은 계약 기준으로 비교합니다.
// 심사 의견(매칭 정확도·계약 성사율을 기존 방식과 비교) 대응으로 두 문항을 더 받습니다.
//  - fitVsPrev: 이번 상대가 기존 방식으로 만나던 상대보다 조건(기술·등급·단가)에 얼마나 맞았나 (-2~2)
//  - prevContacts: 기존 방식으로는 몇 명(곳)을 검토·접촉해야 1건 계약했나 (대표값)
const SURVEY_CHANNELS = ['referral', 'agency', 'jobboard', 'community', 'first'];
const SURVEY_DAYS = [2, 4, 7, 14, 30];
const SURVEY_FIT = [-2, -1, 0, 1, 2];
const SURVEY_CONTACTS = [1, 3, 5, 8, 15];
router.post('/:id/survey', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (!project.contracted_at) return res.status(400).json({ error: '계약이 체결된 뒤에 답할 수 있어요.' });
  const b = req.body || {};
  const channel = String(b.prevChannel || '');
  if (!SURVEY_CHANNELS.includes(channel)) return res.status(400).json({ error: '이전에 주로 쓰던 방법을 골라주세요.' });
  // 처음인 경우·모르는 경우는 비교 기준이 없으므로 기간을 비워 둡니다.
  const days = channel === 'first' || b.prevDays === null || b.prevDays === '' || b.prevDays === undefined ? null : Number(b.prevDays);
  if (days !== null && !SURVEY_DAYS.includes(days)) return res.status(400).json({ error: '걸리던 기간을 골라주세요.' });
  // 처음 이용·모르는 경우는 비교 기준이 없으므로 비워 둡니다(선택 문항).
  const pick = (v, allowed) => (v === null || v === undefined || v === '' ? null : (allowed.includes(Number(v)) ? Number(v) : NaN));
  const fit = channel === 'first' ? null : pick(b.fitVsPrev, SURVEY_FIT);
  const contacts = channel === 'first' ? null : pick(b.prevContacts, SURVEY_CONTACTS);
  if (Number.isNaN(fit)) return res.status(400).json({ error: '조건 적합도를 다시 골라주세요.' });
  if (Number.isNaN(contacts)) return res.status(400).json({ error: '기존에 접촉하던 인원을 다시 골라주세요.' });
  const intent = Number(b.reuseIntent);
  if (!Number.isInteger(intent) || intent < 0 || intent > 10) return res.status(400).json({ error: '다시 이용할 의향을 0~10 중에서 골라주세요.' });
  if (await get('SELECT id FROM contract_surveys WHERE project_id = ? AND user_id = ?', [project.id, req.user.id])) {
    return res.json({ ok: true }); // 이미 답함 (중복 클릭)
  }
  await run(
    'INSERT INTO contract_surveys (project_id, user_id, role, prev_channel, prev_days, reuse_intent, fit_vs_prev, prev_contacts) VALUES (?,?,?,?,?,?,?,?)',
    [project.id, req.user.id, req.user.role, channel, days, intent, fit, contacts]
  );
  res.status(201).json({ ok: true });
});

// [2단계] 프로젝트 완료 요청 — 실제로 일한 프리랜서가 먼저 완료를 알립니다.
router.post('/:id/report-done', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (req.user.id !== project.freelancer_id) {
    return res.status(403).json({ error: '프로젝트 완료 요청은 프리랜서만 할 수 있어요.' });
  }
  // 이미 완료 요청을 보낸 상태라면(중복 클릭 등) 오류 대신 현재 상태를 그대로 돌려줍니다.
  if (project.stage >= 3 || project.status === '완료') {
    return res.json(project);
  }
  if (project.stage !== 2) {
    return res.status(400).json({ error: '계약이 체결된 뒤에 완료 요청을 할 수 있어요.' });
  }

  await run('UPDATE projects SET stage = 3 WHERE id = ?', [project.id]);
  await notify(project.company_id, '완료', '프리랜서가 프로젝트 완료를 요청했어요', `"${project.title}" 프로젝트 완료를 확인해주세요.`);
  res.json(await get('SELECT * FROM projects WHERE id = ?', [project.id]));
});

// [3단계] 프로젝트 완료 확인 — 기업이 최종 확인해야 프로젝트가 종료됩니다.
router.post('/:id/settle', requireAuth, async (req, res) => {
  const project = await loadMyProject(req, res);
  if (!project) return;
  if (req.user.id !== project.company_id) {
    return res.status(403).json({ error: '프로젝트 완료 확인은 기업만 할 수 있어요.' });
  }
  if (project.status === '완료') {
    return res.json(project); // 이미 완료된 프로젝트 (중복 클릭)
  }
  if (project.stage !== 3) return res.status(400).json({ error: '프리랜서가 완료를 요청한 뒤에 확인할 수 있어요.' });

  await run("UPDATE projects SET status = '완료', completed_at = ? WHERE id = ?", [nowStr(), project.id]);
  await notify(project.freelancer_id, '완료', '프로젝트가 완료됐어요', `"${project.title}" 프로젝트가 최종 완료됐습니다. 리뷰를 남겨보세요.`);
  res.json(await get('SELECT * FROM projects WHERE id = ?', [project.id]));
});

// 완료된 프로젝트에 대해 상대방(기업↔프리랜서)을 리뷰/평점
// 리뷰 작성 — 항목별 별점(1~5)·재계약 의사·강점 태그(최대 3개)·후기.
// 예전 화면처럼 rating(1~5)만 보내도 받아 줍니다(항목 점수 없이 종합 평점만 저장).
router.post('/:id/review', requireAuth, async (req, res) => {
  const project = await get('SELECT * FROM projects WHERE id = ?', [req.params.id]);
  if (!project) return res.status(404).json({ error: '프로젝트를 찾을 수 없습니다.' });
  if (project.company_id !== req.user.id && project.freelancer_id !== req.user.id) {
    return res.status(403).json({ error: '이 프로젝트에 대한 권한이 없습니다.' });
  }
  if (project.status !== '완료') {
    return res.status(400).json({ error: '완료된 프로젝트만 리뷰를 남길 수 있어요.' });
  }

  const revieweeId = req.user.id === project.company_id ? project.freelancer_id : project.company_id;
  const revieweeRole = req.user.id === project.company_id ? 'freelancer' : 'company';
  const { criteria, tags: allowedTags } = criteriaFor(revieweeRole);
  const body = req.body || {};

  // 항목별 점수
  const scores = {};
  const raw = body.scores && typeof body.scores === 'object' ? body.scores : {};
  for (const c of criteria) {
    const v = Number(raw[c.key]);
    if (raw[c.key] !== undefined) {
      if (!Number.isInteger(v) || v < 1 || v > 5) return res.status(400).json({ error: '항목별 별점은 1~5 사이로 골라주세요.' });
      scores[c.key] = v;
    }
  }
  let r;
  if (Object.keys(scores).length) {
    if (Object.keys(scores).length !== criteria.length) return res.status(400).json({ error: '모든 항목에 별점을 골라주세요.' });
    const mean = Object.values(scores).reduce((a, v) => a + v, 0) / criteria.length;
    r = Math.min(5, Math.max(1, Math.round(mean)));
  } else {
    r = Number(body.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) return res.status(400).json({ error: '평점은 1~5 사이의 정수여야 해요.' });
  }
  const again = body.again === true ? 1 : body.again === false ? 0 : null;
  const tags = Array.isArray(body.tags) ? [...new Set(body.tags.filter((t) => allowedTags.includes(t)))].slice(0, 3) : [];
  const safeComment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 500) : '';

  const existing = await get('SELECT id FROM reviews WHERE project_id=? AND reviewer_id=?', [project.id, req.user.id]);
  if (existing) return res.status(409).json({ error: '이미 이 프로젝트에 리뷰를 남겼어요.' });

  await run(
    'INSERT INTO reviews (project_id, reviewer_id, reviewee_id, rating, comment, scores_json, again, tags_json) VALUES (?,?,?,?,?,?,?,?)',
    [project.id, req.user.id, revieweeId, r, safeComment, Object.keys(scores).length ? JSON.stringify(scores) : null, again, JSON.stringify(tags)]
  );

  // 블라인드 상호 평가: 상대가 아직 평가하지 않았으면 내용은 숨기고 '평가가 도착했다'고만 알립니다.
  const counterpart = await get('SELECT id FROM reviews WHERE project_id=? AND reviewer_id=?', [project.id, revieweeId]);
  if (counterpart) {
    for (const uid of [revieweeId, req.user.id]) {
      await addNotification(uid, {
        tag: '리뷰', title: '서로의 평가가 공개됐어요',
        body: `"${project.title}" 프로젝트의 상호 평가가 모두 등록돼 공개됐어요.`,
        link: 'projects',
      });
    }
  } else {
    await addNotification(revieweeId, {
      tag: '리뷰', title: '상대방이 평가를 남겼어요',
      body: `"${project.title}" 프로젝트 평가가 도착했어요. 나도 평가를 남기면 서로 공개돼요(${REVEAL_DAYS}일이 지나면 자동 공개).`,
      link: 'projects',
    });
  }

  res.status(201).json({ ok: true, revealed: !!counterpart });
});

router.get('/:id/review', requireAuth, async (req, res) => {
  const project = await get('SELECT * FROM projects WHERE id = ?', [req.params.id]);
  if (!project) return res.status(404).json({ error: '프로젝트를 찾을 수 없습니다.' });
  if (project.company_id !== req.user.id && project.freelancer_id !== req.user.id) {
    return res.status(403).json({ error: '이 프로젝트에 대한 권한이 없습니다.' });
  }
  const rows = await all('SELECT * FROM reviews WHERE project_id = ?', [project.id]);
  const mine = rows.find((r) => r.reviewer_id === req.user.id) || null;
  const receivedRaw = rows.find((r) => r.reviewee_id === req.user.id) || null;
  const revealed = receivedRaw && (mine || String(receivedRaw.created_at).replace('T', ' ').slice(0, 19) <= revealCutoff());
  const revieweeRole = req.user.id === project.company_id ? 'freelancer' : 'company';
  res.json({
    revieweeRole,
    criteria: criteriaFor(revieweeRole),
    myReview: mine ? reviewOut(mine, revieweeRole) : null,
    receivedReview: revealed ? reviewOut(receivedRaw, revieweeRole === 'company' ? 'freelancer' : 'company') : null,
    receivedHidden: !!(receivedRaw && !revealed),
  });
});

module.exports = router;
