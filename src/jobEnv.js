// 공고 '근무·개발 환경' 정보(개선-023)
// 공공·금융 SI 상주 공고에서 지원 전에 자주 묻는 망분리·장비·형상관리·협업 도구를 정해진 칩 중에서 고릅니다.
// - 자유 입력은 받지 않고 아래 목록에 있는 값만 저장합니다(화면 칩·AI 자동 채우기와 같은 목록).
// - 서로 반대인 값(망분리/인터넷 가능, 장비 지급/본인 장비)이 함께 오면 먼저 온 값만 남깁니다.
const JOB_ENV_OPTIONS = [
  '망분리(인터넷 제한)', '인터넷 사용 가능',
  '장비 지급', '본인 장비 지참',
  '보안 프로그램 설치',
  'Git', 'SVN',
  'Jira·Confluence', '슬랙', '팀즈',
  '원격 회의',
];
const EXCLUSIVE = [
  ['망분리(인터넷 제한)', '인터넷 사용 가능'],
  ['장비 지급', '본인 장비 지참'],
];

// 화면·AI가 보낸 값을 목록 순서대로 정리합니다. 배열이 아니면 null(= 값 없음).
function normalizeJobEnv(v) {
  if (!Array.isArray(v)) return null;
  const picked = [];
  for (const raw of v) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!JOB_ENV_OPTIONS.includes(s) || picked.includes(s)) continue;
    const pair = EXCLUSIVE.find((p) => p.includes(s));
    if (pair && pair.some((x) => x !== s && picked.includes(x))) continue;
    picked.push(s);
  }
  return JOB_ENV_OPTIONS.filter((o) => picked.includes(o));
}

function parseJobEnv(json) {
  try { return normalizeJobEnv(JSON.parse(json || '[]')) || []; } catch (e) { return []; }
}

module.exports = { JOB_ENV_OPTIONS, normalizeJobEnv, parseJobEnv };
