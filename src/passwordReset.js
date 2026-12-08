// 비밀번호 찾기(재설정 메일)
// - 이메일을 입력하면 그 계정으로 비밀번호 재설정 링크를 메일로 보냅니다(30분 동안 1번만 사용 가능).
// - 가입 여부가 드러나지 않도록 요청한 쪽에는 결과와 관계없이 같은 응답을 줍니다.
// - 소셜 로그인이 연결된 계정도 재설정 링크를 보냅니다. 이메일로 가입한 뒤 같은 이메일의 소셜 계정을 연결한 경우
//   (기업회원 등) 이메일 로그인을 계속 쓰므로, 링크와 함께 연결된 소셜 버튼으로도 로그인할 수 있다고 알려 줍니다.
// - 관리자가 대신 만들고 아직 넘겨받지 않은 기업 계정은 '계정 연결 링크'로만 넘겨받게 하므로 메일을 보내지 않습니다.
// - 링크 원문은 메일에만 있고 DB에는 해시만 둡니다. 새 비밀번호를 정하면 다른 기기의 로그인은 모두 끊깁니다.
// - 메일 설정(RESEND_API_KEY·MAIL_FROM)이 없으면 보내지 않고, 운영 서버가 아닌 곳(로컬 시험)에서는 링크를 로그에 남깁니다.
const crypto = require('crypto');
const { run, get } = require('./db');
const { emailVerifyEnabled, sendMail, hashToken, siteUrl } = require('./emailVerify');

const TOKEN_TTL_MS = 30 * 60 * 1000; // 재설정 링크는 30분 동안 유효
const RESEND_GAP_MS = 60 * 1000; // 같은 계정으로는 1분에 한 번만 보냄

const PROVIDER_NAMES = { kakao: '카카오', naver: '네이버', google: '구글', facebook: '페이스북', apple: '애플' };

const isProd = () => process.env.NODE_ENV === 'production' || !!process.env.RENDER;

const mailBox = (title, body, footer) => `<div style="font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif; max-width:480px; margin:0 auto; padding:24px; color:#141821; line-height:1.7;">
  <h2 style="font-size:19px; margin:0 0 12px;">${title}</h2>
  ${body}
  <p style="font-size:12.5px; color:#5B6472; margin:0;">${footer}</p>
  <p style="font-size:12px; color:#9AA2AD; margin:20px 0 0;">김프리 · 마켓리어</p>
</div>`;

async function deliver(mail, devNote) {
  if (emailVerifyEnabled()) return sendMail(mail);
  if (!isProd()) console.log(`[김프리] (메일 설정 없음, 시험용) 비밀번호 찾기 메일 → ${mail.to}: ${devNote}`);
}

// 재설정 메일 요청. 대상이 아니거나 1분 안에 이미 보냈으면 아무것도 하지 않습니다.
async function requestPasswordReset(email, req) {
  const user = await get('SELECT * FROM users WHERE email = ?', [email]);
  if (!user || Number(user.claim_pending) === 1) return;
  if (user.pw_reset_sent_at && Date.now() - Date.parse(user.pw_reset_sent_at) < RESEND_GAP_MS) return;
  const nowIso = new Date().toISOString();

  const token = crypto.randomBytes(32).toString('base64url');
  await run(
    'UPDATE users SET pw_reset_hash = ?, pw_reset_expires = ?, pw_reset_sent_at = ? WHERE id = ?',
    [hashToken(token), new Date(Date.now() + TOKEN_TTL_MS).toISOString(), nowIso, user.id]
  );
  const link = `${siteUrl(req)}/?reset_password=${encodeURIComponent(token)}`;
  const social = user.oauth_provider ? (PROVIDER_NAMES[user.oauth_provider] || user.oauth_provider) : '';
  const socialText = social ? `\n\n이 계정은 ${social} 로그인도 연결돼 있어요. 로그인 화면의 '${social}' 버튼으로도 들어올 수 있어요.` : '';
  const socialHtml = social ? `<p style="font-size:13px; color:#5B6472; margin:0 0 20px;">이 계정은 <b>${social} 로그인</b>도 연결돼 있어요. 로그인 화면의 <b>${social}</b> 버튼으로도 들어올 수 있어요.</p>` : '';
  await deliver({
    to: user.email,
    subject: '[김프리] 비밀번호 재설정 안내',
    text: `김프리 비밀번호 찾기를 요청하셨어요.\n\n아래 링크를 열어 새 비밀번호를 정해 주세요(30분 동안 1번만 쓸 수 있어요).\n${link}${socialText}\n\n직접 요청하지 않으셨다면 이 메일은 무시하셔도 됩니다. 비밀번호는 바뀌지 않아요.\n\n김프리 · 마켓리어`,
    html: mailBox('비밀번호 재설정 안내',
      `<p style="font-size:14.5px; margin:0 0 20px;">김프리 비밀번호 찾기를 요청하셨어요. 아래 버튼을 눌러 새 비밀번호를 정해 주세요.</p>
  <p style="margin:0 0 20px;"><a href="${link}" style="display:inline-block; padding:12px 22px; border-radius:10px; background:#141821; color:#ffffff; font-weight:700; text-decoration:none;">새 비밀번호 정하기</a></p>
  <p style="font-size:12.5px; color:#5B6472; margin:0 0 6px;">버튼이 열리지 않으면 이 주소를 복사해 브라우저에 붙여 넣으세요. 링크는 30분 동안 1번만 쓸 수 있어요.</p>
  <p style="font-size:12px; color:#5B6472; word-break:break-all; margin:0 0 20px;">${link}</p>
  ${socialHtml}`,
      '직접 요청하지 않으셨다면 이 메일은 무시하셔도 됩니다. 비밀번호는 바뀌지 않아요.'),
  }, link);
}

// 링크의 토큰이 맞고 만료 전인 회원. 아니면 null.
async function findResetUser(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const user = await get('SELECT * FROM users WHERE pw_reset_hash = ?', [hashToken(token)]);
  if (!user || !user.pw_reset_expires || Date.parse(user.pw_reset_expires) < Date.now()) return null;
  return user;
}

// 새 비밀번호로 바꾸고 링크를 지웁니다. 메일의 링크를 열었으므로 이메일 인증도 끝난 것으로 봅니다.
// 반환값: 바뀐 회원(동시에 두 번 눌러도 한 번만 바뀜) 또는 null
async function completePasswordReset(user, hash, salt) {
  const upd = await run(
    `UPDATE users SET password_hash = ?, password_salt = ?, pw_reset_hash = NULL, pw_reset_expires = NULL,
       email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND pw_reset_hash = ?`,
    [hash, salt, new Date().toISOString(), user.id, user.pw_reset_hash]
  );
  return upd.changes ? user : null;
}

module.exports = { requestPasswordReset, findResetUser, completePasswordReset };
