const { get, all, run } = require('./db');
const { addNotification, pushTo } = require('./notify');
const { blockedIdSet } = require('./blocks');
const { DAILY_CAP, kstDayStart } = require('./coldStart');
const { STACK_CATALOG, matchesCategory } = require('./stackCatalog');

// 내 검색 조건 저장·새 공고 알림(개선-029).
// 프리랜서가 공고 탐색에서 쓰던 조건(검색어·분야·등급·업무·근무지)을 최대 3개 저장해 두면,
// 저장한 뒤에 올라온 공고 중 조건에 맞는 것을 하루 한 번(한국 시간 9~21시) 모아서 알려 줍니다.
// - 공고 목록(GET /api/jobs)과 같은 filterJobs로 비교해, 화면에서 보이는 결과와 알림이 어긋나지 않습니다.
// - 기존 '새 공고' 알림(src/coldStart.js)으로 이미 알린 공고는 빼고, 하루 한도(DAILY_CAP)도 함께 셉니다.
// - 새 공고 알림을 끈 회원(job_alerts = 0)에게는 보내지 않습니다.

const MAX_SAVED = 3;
const Q_MAX = 50;
const SEND_FROM_HOUR = 9;  // 한국 시간
const SEND_TO_HOUR = 21;

const DUTIES = ['PM', 'PL', 'TA', 'SA', 'SE', 'DBA', '개발자', 'QA', '보안', '감리', '기타'];
const GRADES = ['초급', '중급', '고급', '특급'];
// 근무지 지역 목록 — 프론트엔드(공고 등록·공고 탐색)의 LOCATION_OPTIONS와 같은 값입니다.
const LOCATION_REGIONS = ['서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종',
  '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '협의'];

// 공고 목록 필터. jobs는 title·org·stack(배열)·category·duty·grade·location을 가진 객체입니다.
function filterJobs(jobs, { q, category, duty, grade, location } = {}) {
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
  return jobs;
}

// 화면에서 온 조건 정리: '전체'와 목록에 없는 값은 빈 값(조건 없음)으로 봅니다.
function normalizeCond(b = {}) {
  const pick = (v, list) => (list.includes(v) ? v : '');
  return {
    q: typeof b.q === 'string' ? b.q.trim().slice(0, Q_MAX) : '',
    category: pick(b.category, Object.keys(STACK_CATALOG)),
    grade: pick(b.grade, GRADES),
    duty: pick(b.duty, DUTIES),
    location: pick(b.location, [...LOCATION_REGIONS, '원격']),
  };
}

function condLabel(c) {
  return [c.q && `'${c.q}'`, c.category, c.grade, c.duty, c.location].filter(Boolean).join(' · ');
}

async function listSavedSearches(userId) {
  const rows = await all(
    'SELECT id, q, category, grade, duty, location FROM job_saved_searches WHERE user_id = ? ORDER BY id',
    [Number(userId)]
  );
  const p = await get('SELECT COALESCE(job_alerts, 1) AS on_ FROM freelancer_profiles WHERE user_id = ?', [Number(userId)]);
  return { max: MAX_SAVED, alertsOn: !p || Number(p.on_) === 1, searches: rows.map((r) => ({ ...r, label: condLabel(r) })) };
}

// 저장: { ok } 또는 { error, status }
async function addSavedSearch(userId, body) {
  const uid = Number(userId);
  const c = normalizeCond(body);
  if (!condLabel(c)) return { status: 400, error: '검색어나 필터를 하나 이상 고른 뒤 저장해 주세요.' };
  const rows = await all('SELECT q, category, grade, duty, location FROM job_saved_searches WHERE user_id = ?', [uid]);
  const same = (r) => r.q.toLowerCase() === c.q.toLowerCase() && ['category', 'grade', 'duty', 'location'].every((k) => r[k] === c[k]);
  if (rows.some(same)) return { status: 409, error: '이미 저장한 조건이에요.' };
  if (rows.length >= MAX_SAVED) return { status: 400, error: `검색 조건은 최대 ${MAX_SAVED}개까지 저장할 수 있어요. 하나를 지우고 다시 저장해 주세요.` };
  // 저장한 뒤에 올라온 공고만 알리도록 지금까지의 마지막 공고 번호를 적어 둡니다.
  const last = await get('SELECT COALESCE(MAX(id), 0) AS id FROM jobs');
  await run(
    'INSERT INTO job_saved_searches (user_id, q, category, grade, duty, location, last_job_id) VALUES (?,?,?,?,?,?,?)',
    [uid, c.q, c.category, c.grade, c.duty, c.location, Number(last.id)]
  );
  return { ok: true };
}

async function removeSavedSearch(userId, id) {
  await run('DELETE FROM job_saved_searches WHERE user_id = ? AND id = ?', [Number(userId), Number(id)]);
}

// 저장한 조건에 맞는 새 공고를 회원마다 하루 한 번 모아서 알립니다. 보낸 회원 수를 돌려줍니다.
async function checkSavedSearchAlerts(now = Date.now()) {
  const kst = new Date(now + 9 * 3600 * 1000);
  const hour = kst.getUTCHours();
  if (hour < SEND_FROM_HOUR || hour >= SEND_TO_HOUR) return 0; // 밤에는 보내지 않음
  const today = kst.toISOString().slice(0, 10);

  const searches = await all('SELECT * FROM job_saved_searches ORDER BY user_id, id');
  if (!searches.length) return 0;
  const minLast = Math.min(...searches.map((s) => Number(s.last_job_id)));
  const jobs = (await all(
    `SELECT j.id, j.company_id, j.title, j.stack_json, j.category, j.duty, j.grade, j.location, j.deadline, c.name AS company_name
     FROM jobs j LEFT JOIN companies c ON c.user_id = j.company_id
     WHERE j.status = 'open' AND j.id > ? ORDER BY j.id DESC`,
    [minLast]
  ))
    .filter((j) => !j.deadline || j.deadline >= today)
    .map((j) => ({ ...j, id: Number(j.id), org: j.company_name || '알 수 없음', stack: JSON.parse(j.stack_json || '[]') }));
  if (!jobs.length) return 0;
  const maxId = jobs[0].id;

  const byUser = new Map();
  for (const s of searches) {
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
    byUser.get(s.user_id).push(s);
  }

  let sent = 0;
  for (const [uid, list] of byUser) {
    if (list.some((s) => s.last_sent_on === today)) continue; // 오늘 이미 보냄 → 내일 이어서
    if (list.every((s) => Number(s.last_job_id) >= maxId)) continue; // 새 공고 없음
    const opt = await get('SELECT COALESCE(job_alerts, 1) AS on_ FROM freelancer_profiles WHERE user_id = ?', [uid]);
    const alertsOn = !opt || Number(opt.on_) === 1;
    let matches = [];
    if (alertsOn) {
      const { c } = await get("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND tag = '새 공고' AND created_at >= ?", [uid, kstDayStart(now)]);
      if (Number(c) >= DAILY_CAP) continue; // 하루 한도를 채웠으면 확인 위치를 그대로 두고 내일 보냄
      const blocked = await blockedIdSet(uid);
      const seen = new Set([
        ...(await all('SELECT job_id FROM applications WHERE freelancer_id = ?', [uid])).map((r) => Number(r.job_id)),
        ...(await all('SELECT job_id FROM job_dismissals WHERE user_id = ?', [uid])).map((r) => Number(r.job_id)),
        ...(await all("SELECT link FROM notifications WHERE user_id = ? AND tag = '새 공고' AND link LIKE 'jobDetail:%'", [uid]))
          .map((r) => Number(String(r.link).split(':')[1])),
      ]);
      const fresh = jobs.filter((j) => !blocked.has(Number(j.company_id)) && !seen.has(j.id));
      matches = list
        .map((s) => ({ search: s, jobs: filterJobs(fresh.filter((j) => j.id > Number(s.last_job_id)), s) }))
        .filter((m) => m.jobs.length);
    }
    // 보내기 전에 확인 위치를 먼저 옮겨, 중간에 실패해도 같은 공고를 되풀이해 보내지 않게 합니다.
    await run(
      `UPDATE job_saved_searches SET last_job_id = ?${matches.length ? ', last_sent_on = ?' : ''} WHERE user_id = ? AND last_job_id < ?`,
      matches.length ? [maxId, today, uid, maxId] : [maxId, uid, maxId]
    );
    if (!matches.length) continue;

    const found = [...new Map(matches.flatMap((m) => m.jobs).map((j) => [j.id, j])).values()].sort((a, b) => b.id - a.id);
    // 여러 건이면 새 공고가 가장 많이 걸린 조건으로 검색된 공고 목록을 엽니다.
    const main = matches.reduce((a, b) => (b.jobs.length > a.jobs.length ? b : a));
    const top = found.length === 1 ? found[0] : main.jobs[0];
    const link = found.length === 1 ? `jobDetail:${top.id}` : `jobs:${main.search.id}`;
    const title = `저장한 조건에 맞는 새 공고 ${found.length}건`;
    const body = `[${condLabel(main.search)}] ${top.title}(${top.org})${found.length > 1 ? ` 외 ${found.length - 1}건` : ''}`;
    await addNotification(uid, { tag: '새 공고', title, body: body.slice(0, 120), link });
    pushTo(uid, { kind: 'job', title: `🔎 ${title}`, body: body.slice(0, 100), tag: 'saved-search', link });
    sent += 1;
  }
  return sent;
}

module.exports = { filterJobs, listSavedSearches, addSavedSearch, removeSavedSearch, checkSavedSearchAlerts, MAX_SAVED };
