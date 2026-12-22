-- STACKFIT DB 스키마 (SQLite)
-- 역할(role)은 users.role = 'freelancer' | 'company' 로 구분하고,
-- 역할별 부가정보는 freelancer_profiles / companies 테이블에 1:1로 분리했습니다.

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('freelancer','company')),
  oauth_provider TEXT,
  oauth_id       TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS freelancer_profiles (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  role_title  TEXT NOT NULL DEFAULT '',
  years       TEXT NOT NULL DEFAULT '',
  rate        TEXT NOT NULL DEFAULT '',
  stack_json  TEXT NOT NULL DEFAULT '[]',   -- JSON array of strings
  certs_json  TEXT NOT NULL DEFAULT '[]',   -- 보유 자격증 목록
  summary     TEXT NOT NULL DEFAULT '',
  verified    INTEGER NOT NULL DEFAULT 0,
  completion  INTEGER NOT NULL DEFAULT 20,
  resume_filename TEXT,
  resume_original_name TEXT,
  resume_data BLOB,
  grade       TEXT
);

CREATE TABLE IF NOT EXISTS companies (
  user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  contact_person  TEXT NOT NULL DEFAULT '',
  description     TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  stack_json  TEXT NOT NULL DEFAULT '[]',
  certs_json    TEXT NOT NULL DEFAULT '[]',   -- 요구 자격증
  period      TEXT NOT NULL DEFAULT '협의',
  rate        TEXT NOT NULL DEFAULT '협의',
  work_type   TEXT NOT NULL DEFAULT '협의',
  location    TEXT NOT NULL DEFAULT '협의',
  category    TEXT NOT NULL DEFAULT '인프라',
  description TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  deadline    TEXT,
  duty        TEXT,
  grade       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS applications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','accepted','rejected')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(job_id, freelancer_id)
);

CREATE TABLE IF NOT EXISTS saved_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id        INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(freelancer_id, job_id)
);

CREATE TABLE IF NOT EXISTS proposals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id        INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','accepted','declined')),
  message        TEXT NOT NULL DEFAULT '',          -- 기업이 함께 보낸 제안 메시지
  decline_reason TEXT,                            -- 프리랜서가 거절한 사유
  responded_at   TEXT,                            -- 수락/거절한 시각
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  rate          TEXT NOT NULL DEFAULT '협의',
  period        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT '진행중' CHECK (status IN ('진행중','완료','중단')),
  stage         INTEGER NOT NULL DEFAULT 1,   -- 1:계약체결 2:프로젝트진행 3:최종정산
  company_agreed    INTEGER NOT NULL DEFAULT 0,   -- 계약 조건에 기업이 동의했는지
  freelancer_agreed INTEGER NOT NULL DEFAULT 0,   -- 계약 조건에 프리랜서가 동의했는지
  contracted_at          TEXT,                   -- 양측 동의로 계약이 체결된 시각
  completed_at           TEXT,                   -- 기업이 최종 완료 확인한 시각
  contract_filename      TEXT,                   -- 기업이 첨부한 계약서 (계약 체결 필수)
  contract_original_name TEXT,
  contract_data          BLOB,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id        INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  company_last_read_id    INTEGER NOT NULL DEFAULT 0,
  freelancer_last_read_id INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(company_id, freelancer_id, job_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 프로젝트 완료 후 기업↔프리랜서 상호 리뷰/평점 ("찾아줘 세무사" 스타일 신뢰도 지표)
CREATE TABLE IF NOT EXISTS reviews (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  reviewer_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reviewee_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating        INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment       TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(project_id, reviewer_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag         TEXT NOT NULL DEFAULT '알림',
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  is_read     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 잡코리아 스타일: 기업이 프리랜서 프로필을 열람한 기록 ("이력서 열람현황")
CREATE TABLE IF NOT EXISTS profile_views (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 잡코리아 스타일: 프리랜서가 관심있는 기업을 즐겨찾기
CREATE TABLE IF NOT EXISTS followed_companies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(freelancer_id, company_id)
);

-- 이랜서 스타일: 프리랜서가 참여했던 프로젝트 이력(포트폴리오)
CREATE TABLE IF NOT EXISTS portfolios (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  client        TEXT NOT NULL DEFAULT '',
  role_title    TEXT NOT NULL DEFAULT '',
  period        TEXT NOT NULL DEFAULT '',
  stack_json    TEXT NOT NULL DEFAULT '[]',
  description   TEXT NOT NULL DEFAULT '',
  link_url      TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_jobs_company ON jobs(company_id);
CREATE INDEX IF NOT EXISTS idx_applications_job ON applications(job_id);
CREATE INDEX IF NOT EXISTS idx_applications_freelancer ON applications(freelancer_id);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_reviews_reviewee ON reviews(reviewee_id);
CREATE INDEX IF NOT EXISTS idx_profile_views_freelancer ON profile_views(freelancer_id);
CREATE INDEX IF NOT EXISTS idx_followed_companies_freelancer ON followed_companies(freelancer_id);
CREATE INDEX IF NOT EXISTS idx_portfolios_freelancer ON portfolios(freelancer_id);

-- 웹 푸시 알림 구독 정보 (기기별로 하나씩 저장됨)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint      TEXT NOT NULL UNIQUE,
  p256dh        TEXT NOT NULL,
  auth          TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 서버 설정 저장소 (푸시 인증키 등을 환경변수 없이 DB에 보관)
CREATE TABLE IF NOT EXISTS app_settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

-- 기업이 관심 있는 인재를 즐겨찾기 (관심 인재)
CREATE TABLE IF NOT EXISTS saved_talents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(company_id, freelancer_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_talents_company ON saved_talents(company_id);

-- 완료된 프로젝트를 진행 목록에서 빼고 보관함으로 옮겨두는 기능(사용자별로 독립적).
-- 프로젝트 자체는 지우지 않으므로 상대방의 목록과 평점 기록에는 영향이 없습니다.
CREATE TABLE IF NOT EXISTS archived_projects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_archived_projects_user ON archived_projects(user_id);

-- 완료된 프로젝트를 "삭제"하는 기능도 사용자별로 독립적입니다.
-- 실제 프로젝트 레코드는 지우지 않아 상대방의 목록·리뷰·평점에는 영향이 없고,
-- 삭제한 사람의 화면(진행 목록·보관함 모두)에서만 더 이상 보이지 않습니다.
CREATE TABLE IF NOT EXISTS deleted_projects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_deleted_projects_user ON deleted_projects(user_id);

-- 잡코리아 스타일: 프리랜서가 조회한 공고 이력 ("최근 본 공고")
CREATE TABLE IF NOT EXISTS job_views (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id        INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_views_freelancer ON job_views(freelancer_id);
CREATE INDEX IF NOT EXISTS idx_job_views_job ON job_views(job_id);

-- 잡코리아 스타일: 프리랜서가 의심스럽거나 부적절한 공고를 신고
CREATE TABLE IF NOT EXISTS job_reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  freelancer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id        INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  reason        TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(freelancer_id, job_id)
);
CREATE INDEX IF NOT EXISTS idx_job_reports_job ON job_reports(job_id);

-- 잡코리아 스타일: 고객센터의 일반 문의·신고 (특정 공고에 매이지 않음, 프리랜서·기업 회원 공통)
CREATE TABLE IF NOT EXISTS support_inquiries (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id                   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason                    TEXT NOT NULL DEFAULT '',
  content                   TEXT NOT NULL DEFAULT '',
  reply_email               TEXT NOT NULL DEFAULT '',
  attachment_filename       TEXT,
  attachment_original_name  TEXT,
  attachment_data           BLOB,
  status                    TEXT NOT NULL DEFAULT 'pending',
  admin_note                TEXT,
  resolved_at               TEXT,
  created_at                TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_inquiries_user ON support_inquiries(user_id);

-- 고객센터 공지사항 / 이벤트·혜택 (관리자 계정이 작성/수정)
CREATE TABLE IF NOT EXISTS announcements (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('notice','event')),
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_announcements_kind ON announcements(kind);

-- AI 기능 사용 기록 (1인 1일 이용 한도 및 비용 집계용). day는 한국시간 기준 YYYY-MM-DD
CREATE TABLE IF NOT EXISTS ai_usage (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature        TEXT NOT NULL DEFAULT '',
  day            TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_day ON ai_usage(user_id, feature, day);

-- 보안 로그: 로그인 성공·실패·잠금, 관리자 작업 기록 (6개월 보관 후 자동 삭제). ts는 밀리초 타임스탬프
CREATE TABLE IF NOT EXISTS security_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event    TEXT NOT NULL,
  email    TEXT NOT NULL DEFAULT '',
  user_id  INTEGER,
  ip       TEXT NOT NULL DEFAULT '',
  detail   TEXT NOT NULL DEFAULT '',
  ts       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_events_email ON security_events(email, event, ts);
CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(ts);

-- 친구 초대 보상: 초대받은 회원이 활동을 시작하면(프로필 완성·첫 공고) 초대한 회원에게 이용권 1장 적립. 친구 1명당 한 번만
CREATE TABLE IF NOT EXISTS referral_rewards (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitee_id   INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  reason       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_referral_rewards_referrer ON referral_rewards(referrer_id);

-- 채팅 중 잡은 인터뷰 일정 (대화방 1개당 1건, 변경하면 덮어씀). interview_at은 한국시간 'YYYY-MM-DD HH:MM'
CREATE TABLE IF NOT EXISTS interviews (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id  INTEGER NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  interview_at     TEXT NOT NULL,
  mode             TEXT NOT NULL DEFAULT 'offline',
  place            TEXT NOT NULL DEFAULT '',
  link             TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'scheduled',
  reminded         INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_interviews_upcoming ON interviews(status, reminded, interview_at);

-- 경력 검증: 프리랜서가 올린 경력 증빙 서류를 관리자가 확인해 '경력 검증' 배지를 붙입니다.
-- 서류 원본(doc_data)은 검토가 끝나면 바로 지우고 결과만 남깁니다.
CREATE TABLE IF NOT EXISTS career_verifications (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_kind       TEXT NOT NULL DEFAULT '',
  doc_filename   TEXT,
  doc_original_name TEXT,
  doc_data       BLOB,
  memo           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending',
  admin_note     TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_career_verifications_user ON career_verifications(user_id);
CREATE INDEX IF NOT EXISTS idx_career_verifications_status ON career_verifications(status);

-- 경력 검증 서류 파일(한 번에 여러 서류를 함께 올릴 수 있음). 심사가 끝나면 바로 지웁니다.
CREATE TABLE IF NOT EXISTS career_verification_files (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  verification_id INTEGER NOT NULL REFERENCES career_verifications(id) ON DELETE CASCADE,
  filename        TEXT NOT NULL UNIQUE,
  original_name   TEXT NOT NULL DEFAULT '',
  doc_kind        TEXT NOT NULL DEFAULT '',
  data            BLOB,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_career_verification_files_v ON career_verification_files(verification_id);

-- 요금제 사전 신청(정식 출시 전 수요 확인용). 결제는 아직 받지 않습니다.
CREATE TABLE IF NOT EXISTS plan_interests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, plan_id)
);

-- 요금제 결제 주문(1개월 이용권). 전자상거래법상 거래 기록은 5년 보관하므로 회원탈퇴 때 지우지 않습니다(user_id에 FK 없음).
-- status: ready(결제창 열기 전·중) / paid / cancelled(전액·일부 환불, 이용 종료) / failed / mismatch(금액 불일치, 관리자 확인)
CREATE TABLE IF NOT EXISTS plan_orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id       TEXT NOT NULL UNIQUE,
  user_id          INTEGER NOT NULL,
  plan_id          TEXT NOT NULL,
  amount           INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'ready',
  paid_at          TEXT,                    -- UTC 'YYYY-MM-DD HH:MM:SS'
  starts_at        TEXT,
  ends_at          TEXT,
  cancelled_at     TEXT,
  cancelled_amount INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_plan_orders_user ON plan_orders(user_id, status, ends_at);

-- 계약 체결 후 이용 경험 설문: '기존 방식보다 나아졌는가'를 비교하기 위한 기준값(이전 경로·이전 소요 일수)과 재이용 의향
CREATE TABLE IF NOT EXISTS contract_surveys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL,
  prev_channel TEXT NOT NULL,          -- referral / agency / jobboard / community / first
  prev_days    INTEGER,                -- 이전 방식으로 걸리던 일수(모르면 NULL)
  reuse_intent INTEGER NOT NULL,       -- 다음에도 김프리로 구할 의향 0~10
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (project_id, user_id)
);

-- 기업이 제안을 보낸 기록(무료 회원 월간 제안 횟수 계산용). 제안을 취소해도 지우지 않습니다.
CREATE TABLE IF NOT EXISTS proposal_sends (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  freelancer_id INTEGER NOT NULL,
  created_at    TEXT NOT NULL              -- UTC 'YYYY-MM-DD HH:MM:SS'
);
CREATE INDEX IF NOT EXISTS idx_proposal_sends_company ON proposal_sends(company_id, created_at);

-- 활성 사용자(MAU·DAU) 집계: 회원이 앱을 쓴 날(한국 시간)을 하루 한 줄만 기록합니다. 관리자 계정은 기록하지 않습니다.
CREATE TABLE IF NOT EXISTS user_activity_days (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day      TEXT NOT NULL,                 -- 'YYYY-MM-DD' (한국 시간)
  role     TEXT NOT NULL,                 -- freelancer / company
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_user_activity_day ON user_activity_days(day);

-- 마케팅비 기록(CAC 계산용): 관리자가 월·채널·대상별로 쓴 돈을 입력합니다.
-- channel은 가입 경로(signup_source) 값과 같게 씁니다(예: naver_ads). 채널이 특정되지 않는 비용은 'etc'.
-- target: company(기업 유치) / freelancer(프리랜서 유치) / all(공통)
CREATE TABLE IF NOT EXISTS marketing_spend (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  month      TEXT NOT NULL,                -- 'YYYY-MM' (한국 시간 기준 집행 월)
  channel    TEXT NOT NULL,
  target     TEXT NOT NULL DEFAULT 'all',
  amount     INTEGER NOT NULL,             -- 원
  memo       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_marketing_spend_month ON marketing_spend(month);

-- [개선-013] AI 유사 기술 판정: 기술 이름 쌍(정규화해 정렬한 pair_key)마다 한 번만 판정해 저장합니다.
-- verdict: same(같은 기술) / similar(비슷한 계열, 추천 점수 절반 인정) / different. source: ai / admin(관리자가 고침)
CREATE TABLE IF NOT EXISTS tech_similarity (
  pair_key   TEXT PRIMARY KEY,
  tech_a     TEXT NOT NULL,
  tech_b     TEXT NOT NULL,
  verdict    TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'ai',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 상대 회원 차단(개선-018): blocker가 blocked를 차단. 둘 사이 메시지·제안·지원을 막고 서로의 추천·검색에서 뺌
CREATE TABLE IF NOT EXISTS user_blocks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);

-- 추천 공고 '관심 없음'(개선-025): 프리랜서가 추천에서 숨긴 공고와 이유. 맞춤 추천·다음 프로젝트 추천에서 뺌(되돌리면 행 삭제)
CREATE TABLE IF NOT EXISTS job_dismissals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL DEFAULT 'other',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, job_id)
);

-- 내 프로필을 보지 않을 기업(개선-026): 프리랜서가 회사명·사업자번호로 미리 등록한 기업의 인재풀·추천·인재 상세에서 그 프리랜서를 뺌(기업에 알리지 않음)
CREATE TABLE IF NOT EXISTS profile_hidden_companies (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL DEFAULT '',
  name_key   TEXT NOT NULL DEFAULT '',   -- 법인 표기·공백·기호를 뺀 비교값
  biz_no     TEXT NOT NULL DEFAULT '',   -- 숫자 10자리(없으면 빈 값)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_profile_hidden_companies_user ON profile_hidden_companies(user_id);
CREATE INDEX IF NOT EXISTS idx_profile_hidden_companies_key ON profile_hidden_companies(name_key);
CREATE INDEX IF NOT EXISTS idx_profile_hidden_companies_biz ON profile_hidden_companies(biz_no);

-- 내 검색 조건 저장(개선-029): 프리랜서가 공고 탐색 조건을 최대 3개 저장. 저장한 뒤 올라온 맞는 공고를 하루 한 번 모아 알림(빈 값은 조건 없음)
CREATE TABLE IF NOT EXISTS job_saved_searches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  q            TEXT NOT NULL DEFAULT '',
  category     TEXT NOT NULL DEFAULT '',
  grade        TEXT NOT NULL DEFAULT '',
  duty         TEXT NOT NULL DEFAULT '',
  location     TEXT NOT NULL DEFAULT '',
  last_job_id  INTEGER NOT NULL DEFAULT 0,  -- 여기까지의 공고는 확인함(이후 번호만 새 공고로 봄)
  last_sent_on TEXT,                        -- 마지막으로 알린 날(한국 시간 YYYY-MM-DD)
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_saved_searches_user ON job_saved_searches(user_id);
