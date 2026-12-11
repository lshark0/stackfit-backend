const express = require('express');
const { run, get, all } = require('../db');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin, isAdminEmail } = require('../middleware/requireAdmin');
const { wrapAllRoutes } = require('../middleware/asyncHandler');
const { addNotification, pushTo } = require('../notify');
const { signedFileUrl } = require('../fileAccess');
const ai = require('../ai');
const { listSecurityEvents } = require('../securityLog');
const { computePerformance } = require('../performance');
const { computeActivity } = require('../activity');
const { computeCac, parseSpend } = require('../cac');
const proposalQuota = require('../proposalQuota');
const techSimilarity = require('../techSimilarity');

const router = express.Router();
wrapAllRoutes(router);

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const todayStr = () => new Date().toISOString().slice(0, 10);

// 관리자 화면 메뉴 노출 여부를 프론트가 매번 묻지 않아도 되도록, /auth/me에도 isAdmin을 함께 내려줍니다.
// 여기서는 신고된 공고 목록을 처리대기가 먼저 오도록 정렬해 보여줍니다.
router.get('/job-reports', requireAuth, requireAdmin, async (req, res) => {
  const rows = await all(
    `SELECT r.id, r.reason, r.content, r.reply_email, r.status, r.created_at, r.resolved_at, r.admin_note,
       r.attachment_filename, r.attachment_original_name,
       j.id AS job_id, j.title AS job_title, j.status AS job_status,
       c.name AS company_name, c.user_id AS company_id,
       f.name AS reporter_name, r.freelancer_id AS reporter_id
     FROM job_reports r
     JOIN jobs j ON j.id = r.job_id
     LEFT JOIN companies c ON c.user_id = j.company_id
     LEFT JOIN freelancer_profiles f ON f.user_id = r.freelancer_id
     ORDER BY (r.status = 'pending') DESC, r.created_at DESC, r.id DESC`
  );
  res.json({
    reports: rows.map((r) => ({ ...r, attachment_url: signedFileUrl(r.attachment_filename) })),
  });
});

// 신고 처리: 반려(dismiss) / 공고 마감(close_job) / 공고 삭제(delete_job) 중 하나를 선택합니다.
// 이미 처리한 신고도 (공고가 남아있는 한) 다른 조치로 다시 바꿀 수 있습니다.
// 단, 삭제는 되돌릴 수 없습니다 — 공고가 사라지면 이 신고 기록도 함께 사라지기 때문입니다.
router.post('/job-reports/:id/resolve', requireAuth, requireAdmin, async (req, res) => {
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId)) return res.status(400).json({ error: '올바르지 않은 신고 ID입니다.' });
  const { action, note } = req.body || {};
  if (!['dismiss', 'close_job', 'delete_job'].includes(action)) {
    return res.status(400).json({ error: "action은 'dismiss', 'close_job', 'delete_job' 중 하나여야 합니다." });
  }

  const report = await get('SELECT * FROM job_reports WHERE id = ?', [reportId]);
  if (!report) return res.status(404).json({ error: '신고 내역을 찾을 수 없습니다.' });

  const job = await get('SELECT * FROM jobs WHERE id = ?', [report.job_id]);
  if (!job) return res.status(404).json({ error: '이미 삭제된 공고라 더 이상 처리를 바꿀 수 없어요.' });

  // job_reports.job_id는 ON DELETE CASCADE라서, 공고를 먼저 지우면 이 신고 행(및 같은 공고의
  // 다른 신고들)도 함께 사라집니다. 그래서 신고 처리 상태를 먼저 남긴 뒤에 공고를 건드립니다.
  const resolvedStatus = action === 'dismiss' ? 'dismissed' : 'resolved';
  await run(
    'UPDATE job_reports SET status = ?, resolved_at = ?, admin_note = ? WHERE id = ?',
    [resolvedStatus, nowStr(), typeof note === 'string' ? note.trim().slice(0, 300) : '', reportId]
  );

  if (action === 'close_job') {
    if (job.status !== 'closed') {
      await run("UPDATE jobs SET status = 'closed', closed_by = 'admin' WHERE id = ?", [job.id]);
      await addNotification(job.company_id, {
        tag: '공고', title: '공고가 마감 처리됐어요',
        body: `"${job.title}" 공고가 신고 접수에 따라 마감 처리됐습니다. 문의사항은 고객센터로 연락해주세요.`,
        link: `jobDetail:${job.id}`,
      });
      pushTo(job.company_id, {
        kind: 'result', title: '📋 공고가 마감 처리됐어요',
        body: `"${job.title}" 공고가 신고 접수에 따라 마감 처리됐습니다.`,
        tag: `job-closed-${job.id}`, link: `jobDetail:${job.id}`,
      });
    }
  } else if (action === 'dismiss') {
    // 이 신고 때문에 마감됐던 공고를 반려로 바꾸면 다시 열어줍니다.
    // 단, 마감일이 이미 지난 공고는 자연 마감이라 다시 열지 않습니다.
    const deadlineOk = !job.deadline || job.deadline >= todayStr();
    if (job.status === 'closed' && deadlineOk) {
      await run("UPDATE jobs SET status = 'open', closed_by = NULL WHERE id = ?", [job.id]);
      await addNotification(job.company_id, {
        tag: '공고', title: '공고가 다시 열렸어요',
        body: `"${job.title}" 공고가 신고 반려 처리에 따라 다시 게시됐습니다.`,
        link: `jobDetail:${job.id}`,
      });
      pushTo(job.company_id, {
        kind: 'result', title: '✅ 공고가 다시 열렸어요',
        body: `"${job.title}" 공고가 신고 반려 처리에 따라 다시 게시됐습니다.`,
        tag: `job-reopened-${job.id}`, link: `jobDetail:${job.id}`,
      });
    }
  } else if (action === 'delete_job') {
    await addNotification(job.company_id, {
      tag: '공고', title: '공고가 삭제됐어요',
      body: `"${job.title}" 공고가 신고 접수에 따라 삭제됐습니다. 문의사항은 고객센터로 연락해주세요.`,
      link: 'jobs',
    });
    pushTo(job.company_id, {
      kind: 'result', title: '🗑️ 공고가 삭제됐어요',
      body: `"${job.title}" 공고가 신고 접수에 따라 삭제됐습니다.`,
      tag: `job-deleted-${job.id}`, link: 'jobs',
    });
    await run('DELETE FROM jobs WHERE id = ?', [job.id]);
  }

  res.json({ status: resolvedStatus, action });
});

// 1:1 문의 관리: 처리대기가 먼저 오도록 정렬합니다. 답변은 앱 안 '문의·신고 내역'과 알림으로 회원에게 전달됩니다.
router.get('/inquiries', requireAuth, requireAdmin, async (req, res) => {
  const rows = await all(
    `SELECT q.id, q.user_id, q.reason, q.content, q.reply_email, q.status, q.admin_note, q.created_at, q.resolved_at,
       q.attachment_filename, q.attachment_original_name,
       u.email AS account_email, u.role, f.name AS freelancer_name, c.name AS company_name, c.contact_person
     FROM support_inquiries q
     LEFT JOIN users u ON u.id = q.user_id
     LEFT JOIN freelancer_profiles f ON f.user_id = q.user_id
     LEFT JOIN companies c ON c.user_id = q.user_id
     ORDER BY CASE WHEN q.status = 'pending' THEN 0 ELSE 1 END, q.id DESC
     LIMIT 200`
  );
  res.json({
    pending: rows.filter((r) => r.status === 'pending').length,
    inquiries: rows.map((r) => ({
      id: r.id, reason: r.reason, content: r.content, reply_email: r.reply_email, status: r.status,
      answer: r.admin_note || '', created_at: r.created_at, resolved_at: r.resolved_at,
      attachment_original_name: r.attachment_original_name, attachment_url: signedFileUrl(r.attachment_filename),
      role: r.role || '', account_email: r.account_email || '',
      name: r.role === 'company' ? [r.company_name, r.contact_person].filter(Boolean).join(' · ') : (r.freelancer_name || ''),
    })),
  });
});

// 1:1 문의 답변: 답변을 저장하고(다시 고칠 수 있음) 회원에게 알림·푸시를 보냅니다.
//  status: 'resolved'(답변 완료, 답변 필수) / 'dismissed'(답변 없이 종료, 메모 선택)
router.post('/inquiries/:id/answer', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: '올바르지 않은 문의 ID입니다.' });
  const status = (req.body || {}).status === 'dismissed' ? 'dismissed' : 'resolved';
  const answer = String((req.body || {}).answer || '').trim().slice(0, 2000);
  if (status === 'resolved' && !answer) return res.status(400).json({ error: '답변 내용을 적어주세요.' });
  const q = await get('SELECT id, user_id, reason, status, admin_note FROM support_inquiries WHERE id = ?', [id]);
  if (!q) return res.status(404).json({ error: '문의를 찾을 수 없어요.' });
  await run('UPDATE support_inquiries SET status = ?, admin_note = ?, resolved_at = ? WHERE id = ?', [status, answer, nowStr(), id]);
  if (answer) {
    const edited = q.status !== 'pending' && q.admin_note;
    const title = edited ? '문의 답변이 수정됐어요' : '문의에 답변이 등록됐어요';
    const body = `[${q.reason}] ${answer.replace(/\s+/g, ' ')}`;
    await addNotification(q.user_id, { tag: '문의', title, body: body.slice(0, 80), link: 'supportInquiry:1' });
    pushTo(q.user_id, { kind: 'result', title, body: body.slice(0, 100), tag: `inquiry-${id}`, link: 'supportInquiry:1' });
  }
  res.json({ ok: true, status });
});

// 가입 경로 통계: 기간(days) 동안 가입한 회원을 채널(signup_source)·캠페인·유형별로 집계합니다.
// 회원 수가 많지 않은 초기 단계라 DB별 날짜 함수 차이를 피하려고 필요한 컬럼만 읽어 메모리에서 집계합니다.
const toKstDate = (v) => {
  const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? null : new Date(d.getTime() + 9 * 3600 * 1000);
};
// 성과 지표: 매칭 퍼널·소요 시간·추천 점수별 성사율·재이용률·분야별 성과 (days=7/30/90/365/3650=전체)
router.get('/performance', requireAuth, requireAdmin, async (req, res) => {
  const days = [7, 30, 90, 365, 3650].includes(Number(req.query.days)) ? Number(req.query.days) : 90;
  const [perf, activity] = await Promise.all([computePerformance(days), computeActivity()]);
  res.json({ ...perf, activity });
});

// 무료 회원 월간 제안 횟수 한도 (0 = 제한 없음) + 이번 달 사용 현황
router.get('/settings/proposal-limit', requireAuth, requireAdmin, async (req, res) => {
  const limit = await proposalQuota.getLimit();
  const { start } = proposalQuota.kstMonthRange();
  const rows = await all('SELECT company_id, COUNT(*) AS c FROM proposal_sends WHERE created_at >= ? GROUP BY company_id', [start]);
  const counts = rows.map((r) => Number(r.c));
  res.json({
    limit,
    companiesThisMonth: counts.length,
    sendsThisMonth: counts.reduce((a, b) => a + b, 0),
    companiesAtLimit: limit ? counts.filter((c) => c >= limit).length : 0,
    maxPerCompany: counts.length ? Math.max(...counts) : 0,
  });
});
router.put('/settings/proposal-limit', requireAuth, requireAdmin, async (req, res) => {
  const n = Number((req.body || {}).limit);
  if (!Number.isInteger(n) || n < 0 || n > proposalQuota.MAX_LIMIT) {
    return res.status(400).json({ error: `0~${proposalQuota.MAX_LIMIT} 사이의 정수로 입력해주세요. (0 = 제한 없음)` });
  }
  await proposalQuota.setLimit(n);
  res.json({ limit: n });
});

// CAC(고객 획득 비용): 월별·채널별 마케팅비와 신규 가입으로 계산합니다(src/cac.js).
router.get('/cac', requireAuth, requireAdmin, async (req, res) => {
  const months = [3, 6, 12].includes(Number(req.query.months)) ? Number(req.query.months) : 6;
  res.json(await computeCac(months));
});
router.post('/marketing-spend', requireAuth, requireAdmin, async (req, res) => {
  const v = parseSpend(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const r = await run('INSERT INTO marketing_spend (month, channel, target, amount, memo) VALUES (?, ?, ?, ?, ?)', [v.month, v.channel, v.target, v.amount, v.memo]);
  res.status(201).json({ id: r.lastInsertRowid, ...v });
});
router.delete('/marketing-spend/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: '잘못된 요청이에요.' });
  const r = await run('DELETE FROM marketing_spend WHERE id = ?', [id]);
  if (!r.changes) return res.status(404).json({ error: '이미 지워진 기록이에요.' });
  res.json({ ok: true });
});

router.get('/signup-stats', requireAuth, requireAdmin, async (req, res) => {
  const days = Math.min(3650, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const users = await all(
    'SELECT id, role, created_at, signup_source, signup_medium, signup_campaign, referred_by FROM users'
  );
  const inPeriod = users.filter((u) => {
    const d = toKstDate(u.created_at);
    return d && d.getTime() - 9 * 3600 * 1000 >= since.getTime();
  });

  const bump = (map, key, role) => {
    const k = key || '';
    if (!map[k]) map[k] = { key: k, total: 0, freelancer: 0, company: 0 };
    map[k].total++;
    map[k][role] = (map[k][role] || 0) + 1;
  };
  const bySource = {}, byCampaign = {}, daily = {}, referrerCount = {};
  for (const u of inPeriod) {
    bump(bySource, u.signup_source, u.role);
    if (u.signup_campaign) bump(byCampaign, `${u.signup_source || ''}/${u.signup_campaign}`, u.role);
    const day = toKstDate(u.created_at).toISOString().slice(0, 10);
    daily[day] = (daily[day] || 0) + 1;
    if (u.referred_by) referrerCount[u.referred_by] = (referrerCount[u.referred_by] || 0) + 1;
  }

  const topIds = Object.entries(referrerCount).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id]) => Number(id));
  let topReferrers = [];
  if (topIds.length) {
    const ph = topIds.map(() => '?').join(',');
    const rows = await all(
      `SELECT u.id, u.role, f.name AS freelancer_name, c.name AS company_name
       FROM users u LEFT JOIN freelancer_profiles f ON f.user_id = u.id LEFT JOIN companies c ON c.user_id = u.id
       WHERE u.id IN (${ph})`,
      topIds
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    topReferrers = topIds.filter((id) => byId[id]).map((id) => ({
      id, role: byId[id].role,
      name: (byId[id].role === 'company' ? byId[id].company_name : byId[id].freelancer_name) || '이름 미입력',
      count: referrerCount[id],
    }));
  }

  // 관리자 대리 등록(proxy)으로 만든 기업 계정은 어떤 기업인지 바로 볼 수 있게 이름·연결 여부를 함께 내려줍니다.
  const proxyIds = inPeriod.filter((u) => u.signup_source === 'proxy').map((u) => u.id);
  const proxyCompanies = proxyIds.length
    ? (await all(
      `SELECT u.id, u.created_at, u.claim_pending, c.name, c.contact_person
       FROM users u LEFT JOIN companies c ON c.user_id = u.id WHERE u.id IN (${proxyIds.map(() => '?').join(',')})
       ORDER BY u.created_at DESC`,
      proxyIds
    )).map((r) => ({ id: r.id, name: r.name || '회사명 미입력', contactPerson: r.contact_person || '', createdAt: r.created_at, claimPending: Number(r.claim_pending) === 1 }))
    : [];

  const sortDesc = (m) => Object.values(m).sort((a, b) => b.total - a.total);
  res.json({
    proxyCompanies,
    days,
    total: inPeriod.length,
    freelancer: inPeriod.filter((u) => u.role === 'freelancer').length,
    company: inPeriod.filter((u) => u.role === 'company').length,
    referred: inPeriod.filter((u) => u.referred_by).length,
    bySource: sortDesc(bySource),
    byCampaign: sortDesc(byCampaign).slice(0, 20),
    daily: Object.entries(daily).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, count]) => ({ date, count })),
    topReferrers,
  });
});

// AI 사용량 통계 — 기능별 호출 수·토큰·예상 비용(USD/원), 일별 추이, 많이 쓴 회원
const AI_FEATURE_LABELS = { support_chat: 'AI 상담', profile_from_resume: '경력기술서 자동 채우기', career_verify: '경력 검증 AI 심사', job_from_text: '공고 자동 채우기', match_reason: '추천 이유 설명', reco_reason: 'AI 추천 이유(미리보기, 종료)', tech_similarity: '유사 기술 판정' };
router.get('/ai-usage', requireAuth, requireAdmin, async (req, res) => {
  const days = Math.min(3650, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
  const today = ai.kstDay();
  const sinceDay = new Date(Date.parse(today) - (days - 1) * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const fromDay = sinceDay < monthStart ? sinceDay : monthStart;
  const rows = await all(
    'SELECT user_id, feature, day, model, input_tokens, output_tokens FROM ai_usage WHERE day >= ?',
    [fromDay]
  );
  const krwPerUsd = Number(process.env.AI_KRW_PER_USD) || 1400;

  const empty = () => ({ calls: 0, input: 0, output: 0, costUsd: 0, users: new Set() });
  const add = (acc, r, cost) => {
    acc.calls++; acc.input += Number(r.input_tokens); acc.output += Number(r.output_tokens);
    acc.costUsd += cost; acc.users.add(r.user_id);
  };
  const total = empty(), month = empty(), todayAcc = empty();
  const byFeature = {}, daily = {}, byUser = {};
  for (const r of rows) {
    const cost = ai.estimateCostUsd(r.model, r.input_tokens, r.output_tokens);
    if (r.day >= monthStart) add(month, r, cost);
    if (r.day === today) add(todayAcc, r, cost);
    if (r.day < sinceDay) continue;
    add(total, r, cost);
    add(byFeature[r.feature] || (byFeature[r.feature] = empty()), r, cost);
    const d = daily[r.day] || (daily[r.day] = { date: r.day, calls: 0, costUsd: 0 });
    d.calls++; d.costUsd += cost;
    const u = byUser[r.user_id] || (byUser[r.user_id] = { id: r.user_id, calls: 0, costUsd: 0 });
    u.calls++; u.costUsd += cost;
  }
  const out = (a) => ({
    calls: a.calls, users: a.users.size, input: a.input, output: a.output,
    costUsd: Math.round(a.costUsd * 10000) / 10000, costKrw: Math.round(a.costUsd * krwPerUsd),
  });

  const top = Object.values(byUser).sort((a, b) => b.calls - a.calls).slice(0, 10);
  let topUsers = [];
  if (top.length) {
    const ph = top.map(() => '?').join(',');
    const users = await all(
      `SELECT u.id, u.role, f.name AS freelancer_name, c.name AS company_name
       FROM users u LEFT JOIN freelancer_profiles f ON f.user_id = u.id LEFT JOIN companies c ON c.user_id = u.id
       WHERE u.id IN (${ph})`,
      top.map((t) => t.id)
    );
    const byId = Object.fromEntries(users.map((u) => [u.id, u]));
    topUsers = top.map((t) => {
      const u = byId[t.id];
      return {
        id: t.id, role: u ? u.role : null,
        name: u ? ((u.role === 'company' ? u.company_name : u.freelancer_name) || '이름 미입력') : '(탈퇴한 회원)',
        calls: t.calls, costKrw: Math.round(t.costUsd * krwPerUsd),
      };
    });
  }

  res.json({
    days, krwPerUsd,
    model: ai.SUPPORT_MODEL,
    enabled: ai.aiEnabled(),
    limits: ai.DAILY_LIMITS,
    total: out(total), month: out(month), today: out(todayAcc),
    byFeature: Object.entries(byFeature)
      .map(([feature, a]) => ({ feature, label: AI_FEATURE_LABELS[feature] || feature, ...out(a) }))
      .sort((a, b) => b.calls - a.calls),
    daily: Object.values(daily).sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((d) => ({ date: d.date, calls: d.calls, costKrw: Math.round(d.costUsd * krwPerUsd) })),
    topUsers,
  });
});

// 보안 로그 조회 — 최근 로그인 실패·잠금·관리자 작업 등 (6개월 보관)
// [개선-013] AI 유사 기술 판정 목록(최근 500건)과 판정 고치기. 고친 판정은 AI가 다시 덮어쓰지 않습니다.
router.get('/tech-similarity', requireAuth, requireAdmin, async (req, res) => {
  const rows = await techSimilarity.listJudgments();
  res.json({ items: rows, dailyCalls: techSimilarity.DAILY_CALLS, pairsPerCall: techSimilarity.PAIRS_PER_CALL, similarCredit: techSimilarity.SIMILAR_CREDIT_ON, enabled: ai.aiEnabled() && process.env.AI_TECH_SIM_OFF !== '1' });
});
router.put('/tech-similarity', requireAuth, requireAdmin, async (req, res) => {
  const { key, verdict } = req.body || {};
  try {
    await techSimilarity.setVerdict(String(key || ''), String(verdict || ''));
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : '판정을 저장하지 못했어요.' });
  }
});

// 상대 회원 차단 건수(개선-018): 남용·괴롭힘 확인용. 누가 누구를 차단했는지는 보여 주지 않고 건수만.
// multiBlocked = 서로 다른 회원 3명 이상에게 차단당한 회원 수(문제 회원일 수 있어 신고 내역과 함께 확인)
async function blockStats() {
  const rows = await all('SELECT blocked_id, created_at FROM user_blocks');
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const toMs = (v) => (v instanceof Date ? v.getTime() : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? String(v) : String(v).replace(' ', 'T') + 'Z'));
  const byBlocked = {};
  for (const r of rows) byBlocked[r.blocked_id] = (byBlocked[r.blocked_id] || 0) + 1;
  return {
    total: rows.length,
    last7: rows.filter((r) => toMs(r.created_at) >= weekAgo).length,
    multiBlocked: Object.values(byBlocked).filter((n) => n >= 3).length,
  };
}

router.get('/security-events', requireAuth, requireAdmin, async (req, res) => {
  const events = await listSecurityEvents(Number.parseInt(req.query.limit, 10) || 200);
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const recent = events.filter((e) => e.ts >= dayAgo);
  res.json({
    summary: {
      failed24h: recent.filter((e) => e.event === 'login_failed').length,
      locked24h: recent.filter((e) => e.event === 'login_locked').length,
      denied24h: recent.filter((e) => e.event === 'admin_denied').length,
      adminLogins24h: recent.filter((e) => e.event === 'login_success' && /관리자/.test(e.detail)).length,
    },
    blocks: await blockStats(),
    events,
  });
});

// 중복 의심 프리랜서 계정: 로그인 방법만 바꿔 같은 사람이 여러 번 가입한 계정을 찾아 정리합니다.
// 휴대폰 번호가 같거나 이름이 같은 계정끼리 묶고, 각 계정의 활동량을 보여 줘 남길 계정을 고르게 합니다.
const PROVIDER_LABEL = { google: '구글', kakao: '카카오', naver: '네이버' };
const phoneDigits = (p) => String(p || '').replace(/\D/g, '');

async function duplicateFreelancerGroups() {
  const rows = await all(
    `SELECT u.id, u.email, u.oauth_provider, u.created_at, f.name, f.phone, f.completion, f.resume_filename,
       (SELECT COUNT(*) FROM applications a WHERE a.freelancer_id = u.id) AS applications,
       (SELECT COUNT(*) FROM proposals p WHERE p.freelancer_id = u.id) AS proposals,
       (SELECT COUNT(*) FROM projects pr WHERE pr.freelancer_id = u.id) AS projects
     FROM users u JOIN freelancer_profiles f ON f.user_id = u.id
     ORDER BY u.created_at ASC, u.id ASC`
  );
  // 같은 번호·같은 이름으로 이어진 계정을 한 묶음으로 (union-find)
  const parent = new Map(rows.map((r) => [r.id, r.id]));
  const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  const link = (key) => {
    const first = new Map();
    rows.forEach((r) => {
      const k = key(r);
      if (!k) return;
      if (first.has(k)) parent.set(find(r.id), find(first.get(k)));
      else first.set(k, r.id);
    });
  };
  link((r) => phoneDigits(r.phone));
  link((r) => String(r.name || '').replace(/\s/g, ''));
  const byRoot = new Map();
  rows.forEach((r) => {
    const k = find(r.id);
    if (!byRoot.has(k)) byRoot.set(k, []);
    byRoot.get(k).push(r);
  });
  return [...byRoot.values()].filter((g) => g.length > 1).map((g) => g.map((r) => {
    const digits = phoneDigits(r.phone);
    const samePhone = !!digits && g.some((o) => o.id !== r.id && phoneDigits(o.phone) === digits);
    const projects = Number(r.projects);
    // 삭제는 같은 번호의 다른 계정이 있거나, 번호를 한 번도 넣지 않은(프로필 미완성) 계정이면 바로 허용합니다.
    // 이름만 같고 번호가 다른 계정은 다른 사람일 수 있어, 활동(지원·제안·계약)이 전혀 없을 때만
    // 관리자가 '번호를 잘못 입력한 중복 계정'임을 한 번 더 확인하고 삭제할 수 있게 합니다(caution).
    // 계약 이력이 있는 계정·관리자 계정은 막습니다.
    let blocked = '';
    let caution = '';
    const activity = Number(r.applications) + Number(r.proposals) + projects;
    if (isAdminEmail(r.email)) blocked = '관리자 계정';
    else if (projects > 0) blocked = '계약 이력이 있는 계정';
    else if (!samePhone && digits) {
      if (activity > 0) blocked = '이름만 같고 번호가 달라 다른 사람일 수 있음(지원·제안 기록 있음)';
      else caution = '이름만 같고 번호가 달라요. 같은 사람이 번호를 잘못 입력한 중복 계정일 때만 삭제하세요.';
    }
    return {
      id: r.id,
      name: r.name,
      login: PROVIDER_LABEL[r.oauth_provider] ? `${PROVIDER_LABEL[r.oauth_provider]} 로그인` : '이메일 로그인',
      email: /@stackfit\.local$/.test(r.email) ? '' : r.email,
      phoneTail: digits ? digits.slice(-4) : '',
      samePhone,
      createdAt: r.created_at,
      completion: Number(r.completion) || 0,
      hasResume: !!r.resume_filename,
      applications: Number(r.applications),
      proposals: Number(r.proposals),
      projects,
      deletable: !blocked,
      blocked,
      caution,
    };
  }));
}

router.get('/duplicate-freelancers', requireAuth, requireAdmin, async (req, res) => {
  res.json({ groups: await duplicateFreelancerGroups() });
});

// 중복 계정 삭제 — 회원탈퇴와 같이 users 행을 지우면 프로필·지원·제안 등 연관 데이터가 함께 삭제됩니다.
router.delete('/duplicate-freelancers/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const account = (await duplicateFreelancerGroups()).flat().find((a) => a.id === id);
  if (!account) return res.status(404).json({ error: '중복 의심 계정 목록에 없는 계정이에요.' });
  if (!account.deletable) return res.status(400).json({ error: `삭제할 수 없는 계정이에요: ${account.blocked}` });
  if (account.caution && req.query.confirmDifferentPhone !== '1') {
    return res.status(400).json({ error: '휴대폰 번호가 다른 계정이라 한 번 더 확인이 필요해요.', code: 'CONFIRM_DIFFERENT_PHONE' });
  }
  await run('DELETE FROM users WHERE id = ?', [id]);
  require('../tokenRevocation').forgetUser(id);
  res.json({ ok: true });
});

module.exports = router;
