const fs = require('fs');
const path = require('path');

const USE_POSTGRES = !!process.env.DATABASE_URL;

let run, get, all, initDb;

if (USE_POSTGRES) {
  // ---------- PostgreSQL (영구 저장, 운영/배포용) ----------
  const { Pool } = require('pg');
  // DB 연결은 항상 TLS 인증서를 검증합니다(중간자 공격 방지). 접속 주소의 sslmode 값은 pg 버전에 따라
  // 의미가 달라지므로(다음 메이저 버전부터 'require'가 검증 없는 연결로 바뀜) 주소에서 빼고 여기서 명시합니다.
  let connectionString = process.env.DATABASE_URL;
  try {
    const u = new URL(connectionString);
    u.searchParams.delete('sslmode');
    connectionString = u.toString();
  } catch (e) { /* 주소 형식이 특이하면 그대로 사용 */ }
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: true },
  });

  function toPgQuery(sql) {
    let i = 0;
    return sql.replace(/\?/g, () => `$${++i}`);
  }

  async function query(sql, params = []) {
    return pool.query(toPgQuery(sql), params);
  }

  // id 컬럼이 없는(다른 기본키를 쓰는) 테이블은 RETURNING id를 붙이면 안 됩니다.
  const NO_ID_TABLES = ['freelancer_profiles', 'companies', 'app_settings', 'tech_similarity', 'user_activity_days'];
  function targetTable(sql) {
    const m = sql.match(/insert\s+into\s+([a-zA-Z_]+)/i);
    return m ? m[1] : null;
  }

  run = async (sql, params = []) => {
    const isInsert = /^\s*insert/i.test(sql);
    const hasReturning = /returning/i.test(sql);
    const skip = isInsert && NO_ID_TABLES.includes(targetTable(sql));
    const text = isInsert && !hasReturning && !skip ? `${sql} RETURNING id` : sql;
    const res = await query(text, params);
    return {
      lastInsertRowid: isInsert && !skip && res.rows[0] ? res.rows[0].id : undefined,
      changes: res.rowCount,
    };
  };
  get = async (sql, params = []) => {
    const res = await query(sql, params);
    return res.rows[0];
  };
  all = async (sql, params = []) => {
    const res = await query(sql, params);
    return res.rows;
  };

  initDb = async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'schema-postgres.sql'), 'utf8');
    await pool.query(schema);
    await ensureColumnPg('freelancer_profiles', 'resume_filename', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'resume_original_name', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'resume_data', 'BYTEA');
    await ensureColumnPg('conversations', 'company_last_read_id', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('conversations', 'freelancer_last_read_id', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('projects', 'company_agreed', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('projects', 'freelancer_agreed', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('projects', 'contracted_at', 'TEXT');
    await ensureColumnPg('projects', 'end_date', 'TEXT');
    await ensureColumnPg('projects', 'end_alert_at', 'TEXT');
    await ensureColumnPg('projects', 'next_reco_alert_at', 'TEXT');
    // '지금 프로젝트 찾는 중' 표시 유지 기한(YYYY-MM-DD, 지나면 꺼진 것으로 봄)과 만료 전 연장 안내 보낸 시각(개선-021)
    await ensureColumnPg('freelancer_profiles', 'seeking_until', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'seeking_remind_at', 'TEXT');
    await ensureColumnPg('projects', 'completed_at', 'TEXT');
    await ensureColumnPg('projects', 'contract_filename', 'TEXT');
    await ensureColumnPg('projects', 'contract_original_name', 'TEXT');
    await ensureColumnPg('projects', 'contract_data', 'BYTEA');
    await ensureColumnPg('proposals', 'status', "TEXT NOT NULL DEFAULT 'sent'");
    await ensureColumnPg('proposals', 'message', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('proposals', 'decline_reason', 'TEXT');
    await ensureColumnPg('proposals', 'responded_at', 'TEXT');
    await migrateProjectStages();
    await ensureColumnPg('jobs', 'deadline', 'TEXT');
    await ensureColumnPg('jobs', 'duty', 'TEXT');
    await ensureColumnPg('jobs', 'grade', 'TEXT');
    await ensureColumnPg('jobs', 'certs_json', "TEXT NOT NULL DEFAULT '[]'");
    await ensureColumnPg('freelancer_profiles', 'grade', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'certs_json', "TEXT NOT NULL DEFAULT '[]'");
    await ensureColumnPg('users', 'oauth_provider', 'TEXT');
    await ensureColumnPg('users', 'oauth_id', 'TEXT');
    // 알림을 누르면 이동할 화면 링크
    await ensureColumnPg('notifications', 'link', 'TEXT');
    // 채팅 메시지 종류: 일반 글(text) / 인터뷰 일정 카드(interview). meta_json에 카드 내용을 담습니다.
    await ensureColumnPg('messages', 'kind', "TEXT NOT NULL DEFAULT 'text'");
    await ensureColumnPg('messages', 'meta_json', 'TEXT');
    // 지원·제안 시점의 추천 점수(0~100). 추천 점수가 높을수록 실제 계약으로 이어지는지 확인하는 데 씁니다.
    await ensureColumnPg('applications', 'match_score', 'INTEGER');
    await ensureColumnPg('proposals', 'match_score', 'INTEGER');
    // 경력 검증 AI 심사 결과(JSON)와 처리 주체('ai' 또는 'admin')
    await ensureColumnPg('career_verifications', 'ai_result_json', 'TEXT');
    await ensureColumnPg('career_verifications', 'reviewed_by', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('career_verification_files', 'doc_kind', "TEXT NOT NULL DEFAULT ''");
    // 새 공고 맞춤 알림 받기(1=받음)
    await ensureColumnPg('freelancer_profiles', 'job_alerts', 'INTEGER NOT NULL DEFAULT 1');
    // 관리자 공고 대리 등록: 등록한 관리자, 대신 만든 기업 계정의 '계정 연결 전' 상태
    await ensureColumnPg('jobs', 'proxy_by', 'INTEGER');
    // 채팅 메시지 수정·삭제 시각(삭제된 메시지는 내용을 지우고 자리만 남김)
    await ensureColumnPg('messages', 'edited_at', 'TEXT');
    // 구인 기업 사업자등록 확인(형식 확인 'format' / 국세청 진위확인 'nts')
    await ensureColumnPg('companies', 'biz_start_dt', 'TEXT');
    await ensureColumnPg('companies', 'biz_check', 'TEXT');
    await ensureColumnPg('companies', 'biz_status', 'TEXT');
    await ensureColumnPg('companies', 'biz_verified_at', 'TEXT');
    // 심사 의견 대응: 기존 방식 대비 적합도·접촉 수(계약 후 설문), 지원·제안이 어디서 시작됐는지(추천·검색·알림)
    await ensureColumnPg('contract_surveys', 'fit_vs_prev', 'INTEGER');
    await ensureColumnPg('contract_surveys', 'prev_contacts', 'INTEGER');
    await ensureColumnPg('applications', 'source', 'TEXT');
    // 지원할 때 함께 보내는 '이 공고에 전할 말'(200자 이내)과 이 공고 투입 가능일(개선-020)
    await ensureColumnPg('applications', 'note', 'TEXT');
    await ensureColumnPg('applications', 'available_from', 'TEXT');
    // 기업이 지원서를 처음 확인한 시각(개선-022)
    await ensureColumnPg('applications', 'viewed_at', 'TEXT');
    // 불합격 처리할 때 기업이 고른 사유와 '다음에 다시 지원해 주세요' 표시(개선-030)
    await ensureColumnPg('applications', 'reject_reason', 'TEXT');
    await ensureColumnPg('applications', 'reject_invite', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('proposals', 'source', 'TEXT');
    await ensureColumnPg('messages', 'deleted_at', 'TEXT');
    await ensureColumnPg('users', 'claim_pending', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('users', 'claim_nonce', 'TEXT');
    await ensureColumnPg('users', 'proxy_created_by', 'INTEGER');
    // 가입 이메일 인증(src/emailVerify.js)
    await ensureColumnPg('users', 'email_verify_required', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('users', 'email_verified_at', 'TEXT');
    await ensureColumnPg('users', 'email_verify_hash', 'TEXT');
    await ensureColumnPg('users', 'email_verify_expires', 'TEXT');
    await ensureColumnPg('users', 'email_verify_sent_at', 'TEXT');
    // 비밀번호 찾기(재설정 링크, src/passwordReset.js)
    await ensureColumnPg('users', 'pw_reset_hash', 'TEXT');
    await ensureColumnPg('users', 'pw_reset_expires', 'TEXT');
    await ensureColumnPg('users', 'pw_reset_sent_at', 'TEXT');
    // 프리랜서 연락처 + 제안 받기 설정
    await ensureColumnPg('freelancer_profiles', 'phone', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('freelancer_profiles', 'email', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('freelancer_profiles', 'accept_proposals', 'INTEGER NOT NULL DEFAULT 1');
    await ensureColumnPg('freelancer_profiles', 'share_phone', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumnPg('freelancer_profiles', 'share_email', 'INTEGER NOT NULL DEFAULT 0');
    // 기업 담당자/회사 연락처
    await ensureColumnPg('companies', 'contact_position', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'company_phone', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'phone', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'email', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'address', "TEXT NOT NULL DEFAULT ''");
    // 잡코리아 스타일 가입 양식: 생년월일/성별(프리랜서), 기업형태/사업자등록번호/대표자명(기업)
    await ensureColumnPg('freelancer_profiles', 'birth_date', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'gender', 'TEXT');
    await ensureColumnPg('companies', 'company_type', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'biz_reg_no', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('companies', 'ceo_name', "TEXT NOT NULL DEFAULT ''");
    // 공고 신고 처리 상태 (관리자가 반려/마감처리/삭제 중 하나로 처리)
    await ensureColumnPg('job_reports', 'status', "TEXT NOT NULL DEFAULT 'pending'");
    await ensureColumnPg('job_reports', 'resolved_at', 'TEXT');
    await ensureColumnPg('job_reports', 'admin_note', 'TEXT');
    // 잡코리아 스타일 문의·신고 양식: 상세 내용, 답변받을 이메일, 첨부파일
    await ensureColumnPg('job_reports', 'content', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('job_reports', 'reply_email', "TEXT NOT NULL DEFAULT ''");
    await ensureColumnPg('job_reports', 'attachment_filename', 'TEXT');
    await ensureColumnPg('job_reports', 'attachment_original_name', 'TEXT');
    await ensureColumnPg('job_reports', 'attachment_data', 'BYTEA');
    // 잡코리아 스타일 "바로 지원하기" 확인 화면에 "MM/DD HH:mm 저장" 형태로 보여주기 위한 프로필 최종 수정 시각
    await ensureColumnPg('freelancer_profiles', 'updated_at', 'TEXT');
    // 추천 점수의 근무 조건 요소: 공고 투입 예정일, 프리랜서 투입 가능일·선호 근무 형태·근무 가능 지역
    await ensureColumnPg('jobs', 'start_date', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'available_from', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'pref_work_type', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'pref_regions_json', "TEXT NOT NULL DEFAULT '[]'");
    // 친구 초대 코드 + 가입 경로(어느 채널/캠페인으로 들어왔는지)
    await ensureColumnPg('users', 'referral_code', 'TEXT');
    await ensureColumnPg('users', 'referred_by', 'INTEGER');
    await ensureColumnPg('users', 'signup_source', 'TEXT');
    await ensureColumnPg('users', 'signup_medium', 'TEXT');
    await ensureColumnPg('users', 'signup_campaign', 'TEXT');
    await pool.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oauth ON users(oauth_provider, oauth_id) WHERE oauth_provider IS NOT NULL'
    );
    await pool.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_refcode ON users(referral_code) WHERE referral_code IS NOT NULL'
    );
    // 휴대폰 본인인증(포트원): CI로 1인 1계정을 보장합니다.
    await ensureColumnPg('users', 'ci', 'TEXT');
    await ensureColumnPg('users', 'di', 'TEXT');
    await ensureColumnPg('users', 'identity_verified_at', 'TEXT');
    // 관리자 2단계 인증(TOTP): 비밀값은 암호화 저장, 마지막 사용 구간(재사용 방지), 백업 코드 해시
    await ensureColumnPg('users', 'totp_secret', 'TEXT');
    await ensureColumnPg('users', 'totp_enabled_at', 'TEXT');
    await ensureColumnPg('users', 'totp_last_counter', 'BIGINT NOT NULL DEFAULT 0');
    await ensureColumnPg('users', 'totp_backup_codes', 'TEXT');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ci ON users(ci) WHERE ci IS NOT NULL');
    // 본인인증 건 번호는 한 번만 쓸 수 있고(재사용 방지), DI로도 같은 사람의 중복 가입을 막습니다.
    await ensureColumnPg('users', 'identity_verification_id', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'ai_reason', 'INTEGER NOT NULL DEFAULT 1'); // 기업의 'AI 추천 이유 설명'에 내 프로필 사용 허용
    await ensureColumnPg('jobs', 'closed_by', 'TEXT');
    // 항목별 평가(JSON {항목: 1~5}), 재계약 의사(1/0), 강점 태그(JSON 배열)
    await ensureColumnPg('reviews', 'scores_json', 'TEXT');
    await ensureColumnPg('freelancer_profiles', 'education_json', "TEXT NOT NULL DEFAULT '[]'"); // 학력(JSON 배열)
    await ensureColumnPg('reviews', 'again', 'INTEGER');
    await ensureColumnPg('reviews', 'tags_json', 'TEXT'); // 공고를 마감한 주체: company(기업 직접)·admin(신고 처리)·deadline(마감일 경과)
    await ensureColumnPg('proposals', 'rehire_project_id', 'INTEGER'); // '다시 함께 일하기' 제안이면 함께 끝낸 지난 프로젝트 id
    await ensureColumnPg('users', 'tokens_valid_after', 'INTEGER'); // 이 시각(초) 이전에 발급된 로그인 토큰은 무효(비밀번호 변경 등)
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ivid ON users(identity_verification_id) WHERE identity_verification_id IS NOT NULL');
    // 예전 시험 인증으로 같은 DI가 이미 겹쳐 있으면 색인을 만들 수 없으므로, 서버 시작은 막지 않고 경고만 남깁니다(가입 때 DI 중복은 따로 확인함).
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_di ON users(di) WHERE di IS NOT NULL')
      .catch((e) => console.warn('[김프리] DI 중복 방지 색인을 만들지 못했어요:', e.message));
    await removeDemoAccounts();
    // DB가 어느 업체·지역에 있는지 확인용(개인정보처리방침의 국외 이전 고지). 접속 계정·비밀번호는 출력하지 않습니다.
    try {
      const host = new URL(process.env.DATABASE_URL).hostname;
      console.log(`[김프리] DB 호스트 지역: ${host.split('.').slice(1).join('.') || host}`);
    } catch (e) { /* 무시 */ }
    console.log('[김프리] PostgreSQL 연결 및 스키마 준비 완료 (영구 저장)');
  };

  async function ensureColumnPg(table, column, ddl) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${ddl}`);
  }
} else {
  // ---------- SQLite (로컬 개발용, 데이터는 컨테이너/디스크가 살아있는 동안만 유지) ----------
  const { DatabaseSync } = require('node:sqlite');

  const DATA_DIR = path.join(__dirname, '..', 'data');
  const DB_PATH = path.join(DATA_DIR, 'stackfit.db');
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const isNew = !fs.existsSync(DB_PATH);

  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA foreign_keys = ON;');

  run = async (sql, params = []) => db.prepare(sql).run(...params);
  get = async (sql, params = []) => db.prepare(sql).get(...params);
  all = async (sql, params = []) => db.prepare(sql).all(...params);

  initDb = async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    db.exec(schema);
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN resume_filename TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN resume_original_name TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN resume_data BLOB'); } catch (e) {}
    try { db.exec('ALTER TABLE conversations ADD COLUMN company_last_read_id INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
    try { db.exec('ALTER TABLE conversations ADD COLUMN freelancer_last_read_id INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN company_agreed INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN freelancer_agreed INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN contracted_at TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN end_date TEXT'); } catch (e) {} // 종료 예정일 YYYY-MM-DD(개선-009)
    try { db.exec('ALTER TABLE projects ADD COLUMN end_alert_at TEXT'); } catch (e) {} // 종료 2주 전 기업 알림 보낸 시각(개선-009)
    try { db.exec('ALTER TABLE projects ADD COLUMN next_reco_alert_at TEXT'); } catch (e) {} // 종료 30일 전 프리랜서 다음 프로젝트 추천 보낸 시각(개선-010)
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN seeking_until TEXT'); } catch (e) {} // '지금 프로젝트 찾는 중' 유지 기한(개선-021)
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN seeking_remind_at TEXT'); } catch (e) {} // 찾는 중 만료 전 연장 안내 보낸 시각(개선-021)
    try { db.exec('ALTER TABLE projects ADD COLUMN completed_at TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN contract_filename TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN contract_original_name TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE projects ADD COLUMN contract_data BLOB'); } catch (e) {}
    try { db.exec("ALTER TABLE proposals ADD COLUMN status TEXT NOT NULL DEFAULT 'sent'"); } catch (e) {}
    try { db.exec("ALTER TABLE proposals ADD COLUMN message TEXT NOT NULL DEFAULT ''"); } catch (e) {}
    try { db.exec('ALTER TABLE proposals ADD COLUMN decline_reason TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE proposals ADD COLUMN responded_at TEXT'); } catch (e) {}
    await migrateProjectStages();
    try { db.exec('ALTER TABLE jobs ADD COLUMN deadline TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE jobs ADD COLUMN duty TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE jobs ADD COLUMN grade TEXT'); } catch (e) {}
    try { db.exec("ALTER TABLE jobs ADD COLUMN certs_json TEXT NOT NULL DEFAULT '[]'"); } catch (e) {}
    try { db.exec('ALTER TABLE freelancer_profiles ADD COLUMN grade TEXT'); } catch (e) {}
    try { db.exec("ALTER TABLE freelancer_profiles ADD COLUMN certs_json TEXT NOT NULL DEFAULT '[]'"); } catch (e) {}
    try { db.exec('ALTER TABLE users ADD COLUMN oauth_provider TEXT'); } catch (e) {}
    try { db.exec('ALTER TABLE users ADD COLUMN oauth_id TEXT'); } catch (e) {}
    const addCol = (table, col, ddl) => { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`); } catch (e) {} };
    addCol('notifications', 'link', 'TEXT');
    addCol('messages', 'kind', "TEXT NOT NULL DEFAULT 'text'");
    addCol('messages', 'meta_json', 'TEXT');
    addCol('applications', 'match_score', 'INTEGER');
    addCol('proposals', 'match_score', 'INTEGER');
    addCol('career_verifications', 'ai_result_json', 'TEXT');
    addCol('career_verifications', 'reviewed_by', "TEXT NOT NULL DEFAULT ''");
    addCol('career_verification_files', 'doc_kind', "TEXT NOT NULL DEFAULT ''");
    addCol('freelancer_profiles', 'job_alerts', 'INTEGER NOT NULL DEFAULT 1');
    addCol('jobs', 'proxy_by', 'INTEGER');
    addCol('messages', 'edited_at', 'TEXT');
    addCol('companies', 'biz_start_dt', 'TEXT');
    addCol('companies', 'biz_check', 'TEXT');
    addCol('companies', 'biz_status', 'TEXT');
    addCol('companies', 'biz_verified_at', 'TEXT');
    addCol('contract_surveys', 'fit_vs_prev', 'INTEGER');
    addCol('contract_surveys', 'prev_contacts', 'INTEGER');
    addCol('applications', 'source', 'TEXT');
    addCol('applications', 'note', 'TEXT'); // 지원할 때 전할 말(200자 이내, 개선-020)
    addCol('applications', 'available_from', 'TEXT'); // 이 공고 투입 가능일 YYYY-MM-DD(개선-020)
    addCol('applications', 'viewed_at', 'TEXT'); // 기업이 지원서를 처음 확인한 시각(개선-022)
    addCol('applications', 'reject_reason', 'TEXT'); // 불합격 사유(기업이 고른 경우만, 개선-030)
    addCol('applications', 'reject_invite', 'INTEGER NOT NULL DEFAULT 0'); // '다음에 다시 지원해 주세요'(개선-030)
    addCol('proposals', 'source', 'TEXT');
    addCol('messages', 'deleted_at', 'TEXT');
    addCol('users', 'claim_pending', 'INTEGER NOT NULL DEFAULT 0');
    addCol('users', 'claim_nonce', 'TEXT');
    addCol('users', 'proxy_created_by', 'INTEGER');
    addCol('users', 'email_verify_required', 'INTEGER NOT NULL DEFAULT 0');
    addCol('users', 'email_verified_at', 'TEXT');
    addCol('users', 'email_verify_hash', 'TEXT');
    addCol('users', 'email_verify_expires', 'TEXT');
    addCol('users', 'email_verify_sent_at', 'TEXT');
    addCol('users', 'pw_reset_hash', 'TEXT');
    addCol('users', 'pw_reset_expires', 'TEXT');
    addCol('users', 'pw_reset_sent_at', 'TEXT');
    addCol('freelancer_profiles', 'phone', "TEXT NOT NULL DEFAULT ''");
    addCol('freelancer_profiles', 'email', "TEXT NOT NULL DEFAULT ''");
    addCol('freelancer_profiles', 'accept_proposals', 'INTEGER NOT NULL DEFAULT 1');
    addCol('freelancer_profiles', 'share_phone', 'INTEGER NOT NULL DEFAULT 0');
    addCol('freelancer_profiles', 'share_email', 'INTEGER NOT NULL DEFAULT 0');
    addCol('companies', 'contact_position', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'company_phone', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'phone', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'email', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'address', "TEXT NOT NULL DEFAULT ''");
    // 잡코리아 스타일 가입 양식: 생년월일/성별(프리랜서), 기업형태/사업자등록번호/대표자명(기업)
    addCol('freelancer_profiles', 'birth_date', 'TEXT');
    addCol('freelancer_profiles', 'gender', 'TEXT');
    addCol('companies', 'company_type', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'biz_reg_no', "TEXT NOT NULL DEFAULT ''");
    addCol('companies', 'ceo_name', "TEXT NOT NULL DEFAULT ''");
    // 공고 신고 처리 상태 (관리자가 반려/마감처리/삭제 중 하나로 처리)
    addCol('job_reports', 'status', "TEXT NOT NULL DEFAULT 'pending'");
    addCol('job_reports', 'resolved_at', 'TEXT');
    addCol('job_reports', 'admin_note', 'TEXT');
    // 잡코리아 스타일 문의·신고 양식: 상세 내용, 답변받을 이메일, 첨부파일
    addCol('job_reports', 'content', "TEXT NOT NULL DEFAULT ''");
    addCol('job_reports', 'reply_email', "TEXT NOT NULL DEFAULT ''");
    addCol('job_reports', 'attachment_filename', 'TEXT');
    addCol('job_reports', 'attachment_original_name', 'TEXT');
    addCol('job_reports', 'attachment_data', 'BLOB');
    // 잡코리아 스타일 "바로 지원하기" 확인 화면에 "MM/DD HH:mm 저장" 형태로 보여주기 위한 프로필 최종 수정 시각
    addCol('freelancer_profiles', 'updated_at', 'TEXT');
    // 추천 점수의 근무 조건 요소: 공고 투입 예정일, 프리랜서 투입 가능일·선호 근무 형태·근무 가능 지역
    addCol('jobs', 'start_date', 'TEXT');
    addCol('freelancer_profiles', 'available_from', 'TEXT');
    addCol('freelancer_profiles', 'pref_work_type', 'TEXT');
    addCol('freelancer_profiles', 'pref_regions_json', "TEXT NOT NULL DEFAULT '[]'");
    // 친구 초대 코드 + 가입 경로(어느 채널/캠페인으로 들어왔는지)
    addCol('users', 'referral_code', 'TEXT');
    addCol('users', 'referred_by', 'INTEGER');
    addCol('users', 'signup_source', 'TEXT');
    addCol('users', 'signup_medium', 'TEXT');
    addCol('users', 'signup_campaign', 'TEXT');
    try {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oauth ON users(oauth_provider, oauth_id) WHERE oauth_provider IS NOT NULL');
    } catch (e) {}
    try {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_refcode ON users(referral_code) WHERE referral_code IS NOT NULL');
    } catch (e) {}
    addCol('users', 'ci', 'TEXT');
    addCol('users', 'di', 'TEXT');
    addCol('users', 'identity_verified_at', 'TEXT');
    addCol('users', 'totp_secret', 'TEXT');
    addCol('users', 'totp_enabled_at', 'TEXT');
    addCol('users', 'totp_last_counter', 'INTEGER NOT NULL DEFAULT 0');
    addCol('users', 'totp_backup_codes', 'TEXT');
    try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ci ON users(ci) WHERE ci IS NOT NULL'); } catch (e) {}
    addCol('users', 'identity_verification_id', 'TEXT');
    addCol('freelancer_profiles', 'ai_reason', 'INTEGER NOT NULL DEFAULT 1'); // 기업의 'AI 추천 이유 설명'에 내 프로필 사용 허용
    addCol('jobs', 'closed_by', 'TEXT');
    // 항목별 평가(JSON {항목: 1~5}), 재계약 의사(1/0), 강점 태그(JSON 배열)
    addCol('reviews', 'scores_json', 'TEXT');
    addCol('freelancer_profiles', 'education_json', "TEXT NOT NULL DEFAULT '[]'"); // 학력(JSON 배열)
    addCol('reviews', 'again', 'INTEGER');
    addCol('reviews', 'tags_json', 'TEXT'); // 공고를 마감한 주체: company(기업 직접)·admin(신고 처리)·deadline(마감일 경과)
    addCol('proposals', 'rehire_project_id', 'INTEGER'); // '다시 함께 일하기' 제안이면 함께 끝낸 지난 프로젝트 id
    addCol('users', 'tokens_valid_after', 'INTEGER'); // 이 시각(초) 이전에 발급된 로그인 토큰은 무효(비밀번호 변경 등)
    try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ivid ON users(identity_verification_id) WHERE identity_verification_id IS NOT NULL'); } catch (e) {}
    try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_di ON users(di) WHERE di IS NOT NULL'); } catch (e) {}
    await removeDemoAccounts();
    console.log('[김프리] SQLite 로컬 DB 준비 완료 (data/stackfit.db, 로컬 개발 전용)');
  };
}

// 프로젝트 단계를 4단계(계약체결/계약금정산/진행/최종정산)에서
// 3단계(계약체결/프로젝트진행/최종정산)로 한 번만 변환합니다.
// 계약금은 실제로 지급되지 않고 다음 달부터 월 정산이 시작되므로 '계약금 정산' 단계를 없앴습니다.
async function migrateProjectStages() {
  try {
    const done = await get("SELECT value FROM app_settings WHERE key = 'stage_v3_migrated'");
    if (done) return;
    // 1,2 → 1(계약 체결) / 3 → 2(프로젝트 진행) / 4 → 3(최종 정산)
    await run('UPDATE projects SET stage = 1 WHERE stage <= 2');
    await run('UPDATE projects SET stage = 2 WHERE stage = 3');
    await run('UPDATE projects SET stage = 3 WHERE stage = 4');
    // 이미 완료된 프로젝트는 양측이 계약에 동의한 것으로 간주합니다.
    await run("UPDATE projects SET company_agreed = 1, freelancer_agreed = 1 WHERE stage >= 2 OR status = '완료'");
    await run('INSERT INTO app_settings (key, value) VALUES (?,?)', ['stage_v3_migrated', '1']);
    console.log('[김프리] 프로젝트 단계를 3단계 체계로 변환했습니다.');
  } catch (e) {
    console.warn('[김프리] 프로젝트 단계 변환 건너뜀:', e.message);
  }
}

async function removeDemoAccounts() {
  const demoEmails = [
    'lee@stackfit.dev', 'park@stackfit.dev', 'lee2@stackfit.dev', 'choi@stackfit.dev',
    'hr@hanbit.dev', 'hr@dfl.dev',
  ];
  for (const email of demoEmails) {
    const user = await get('SELECT id FROM users WHERE email = ?', [email]);
    if (user) {
      await run('DELETE FROM users WHERE id = ?', [user.id]); // 연관 데이터는 CASCADE로 함께 삭제됨
      console.log(`[김프리] 데모 계정 삭제: ${email}`);
    }
  }
}

module.exports = { run, get, all, initDb, USE_POSTGRES };
