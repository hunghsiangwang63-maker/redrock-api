/**
 * emailService.js - 使用 Resend HTTP API 發送 Email
 * Railway 封鎖 SMTP，改用 Resend REST API
 */

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.FROM_EMAIL || 'noreply@redrocktaiwan.com';
const FROM_NAME = '紅石攀岩 RedRock';
const CLIENT_URL = process.env.CLIENT_URL || 'https://app.redrocktaiwan.com';
const { isMinor } = require('../utils/age');

// HTML 跳脫：避免使用者可控字串（姓名/課程名/項目名等）注入 HTML 進信件內容
const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

// 由 HTML 產生純文字版：連結轉成「文字 (網址)」、其餘標籤移除。
// 沒有傳 text 時若只放主旨，純文字模式／過濾按鈕的信箱收到的信就完全沒有連結。
const htmlToText = (html) => String(html || '')
  .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => {
    const l = label.replace(/<[^>]+>/g, '').trim();
    return !l || l === url ? url : `${l} (${url})`;
  })
  .replace(/<(br|p|\/p|\/h\d|\/div|\/li)(\s[^>]*)?\/?>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();


// ── 信件語言（2026-12-03）──────────────────────────────────────────────
// 會員在 App 切換語言時存到 members.preferredLang（zh／en／ja，見 PUT /auth/member/lang）；沒有偏好＝中文。
// 寄信函式用 L(lang, 中文, 英文, 日文) 選文字；語言來源：①呼叫端傳入的 lang ②依收件信箱找對應會員的偏好
// （同信箱有家長與孩子帳號時，優先看非子帳號）③找不到＝中文。**只有已改成多語的信件會用到**（見各函式）。
const normLang = (l) => (l === 'en' || l === 'ja') ? l : 'zh';
const L = (lang, zh, en, ja) => (lang === 'ja' ? (ja ?? en ?? zh) : lang === 'en' ? (en ?? zh) : zh);
// 依信箱查偏好；找不到偏好回 null（讓呼叫端可再試其他來源）
const langByEmail = async (email) => {
  try {
    const e = Array.isArray(email) ? email[0] : email;
    if (!e) return null;
    const { getDb } = require('../config/firebase');
    const snap = await getDb().collection('members').where('email', '==', e).limit(10).get();
    const docs = snap.docs.map(d => d.data());
    const hit = docs.find(d => d.isChildAccount !== true && d.preferredLang) || docs.find(d => d.preferredLang);
    return hit ? normLang(hit.preferredLang) : null;
  } catch (err) { return null; }
};
// 依會員 id 查偏好（子帳號用家長的）；找不到回 null
const langByMemberId = async (memberId) => {
  try {
    if (!memberId) return null;
    const { getDb } = require('../config/firebase');
    const db = getDb();
    const d = await db.collection('members').doc(memberId).get();
    if (!d.exists) return null;
    const m = d.data();
    if (m.isChildAccount && m.parentMemberId) {
      const pd = await db.collection('members').doc(m.parentMemberId).get();
      if (pd.exists && pd.data().preferredLang) return normLang(pd.data().preferredLang);
    }
    return m.preferredLang ? normLang(m.preferredLang) : null;
  } catch (err) { return null; }
};
const FOOT = (lang) => `<p style="color:#999;font-size:12px">${L(lang, '紅石攀岩 RedRock | redrocktaiwan.com', 'RedRock Climbing Gym | redrocktaiwan.com', 'RedRock クライミングジム | redrocktaiwan.com')}</p>`;
const HELLO = (lang, name) => L(lang, `親愛的 ${esc(name)}，`, `Dear ${esc(name)},`, `${esc(name)} 様`);
const MONEY = (n) => `NT$${Number(n || 0).toLocaleString()}`;

/**
 * 核心發信函式
 */
const sendEmail = async ({ to, cc, bcc, subject, html, text, attachments }) => {
  if (!RESEND_API_KEY) {
    console.warn('[Email] RESEND_API_KEY 未設定，跳過發信');
    return { skipped: true };
  }
  try {
    const payload = {
      from: `${FROM_NAME} <${FROM_EMAIL}>`,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text: text || htmlToText(html) || subject,
    };
    // 副本收件人（選填；字串或陣列）
    const ccList = (Array.isArray(cc) ? cc : (cc ? [cc] : [])).filter(Boolean);
    if (ccList.length) payload.cc = ccList;
    // 密件副本（選填；字串或陣列）——群發通知用（如賽前通知），彼此看不到對方信箱
    const bccList = (Array.isArray(bcc) ? bcc : (bcc ? [bcc] : [])).filter(Boolean);
    if (bccList.length) payload.bcc = bccList;
    // 附件：Resend 格式 [{ filename, content(base64 字串) }]
    if (Array.isArray(attachments) && attachments.length) payload.attachments = attachments;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `Resend error ${res.status}`);
    console.log(`[Email] 已發送 "${subject}" → ${to} (id: ${data.id})`);
    return { success: true, id: data.id };
  } catch (err) {
    console.error('[Email] 發送失敗:', err.message);
    return { error: err.message };
  }
};

// ── Email 驗證信 ────────────────────────────────────────────────
const sendEmailVerification = async (memberId, email, name) => {
  const { getDb, COLLECTIONS } = require('../config/firebase');
  const db = getDb();
  // 沿用未過期的既有 token（重寄多封信連結一致、點任一封都有效），過期/沒有才換新
  const mDoc = await db.collection(COLLECTIONS.MEMBERS).doc(memberId).get();
  const cur = mDoc.exists ? mDoc.data() : {};
  const curExpiry = cur.emailVerifyExpiry?.toDate?.() || null;
  let token = (cur.emailVerifyToken && curExpiry && curExpiry > new Date()) ? cur.emailVerifyToken : null;
  const expiry = new Date(Date.now() + 24 * 3600 * 1000);
  if (!token) token = require('crypto').randomBytes(32).toString('hex');

  await db.collection(COLLECTIONS.MEMBERS).doc(memberId).update({
    emailVerifyToken: token,
    emailVerifyExpiry: expiry,   // 效期一律展延 24 小時
  });

  // 修正：改用自訂網域（與 linepay.js/jkopay.js 的 API_URL fallback 一致）——
  // 舊的 Railway 原始網址 fallback 是自訂網域遷移前的殘留，萬一日後 DDoS 應變開啟
  // EDGE_ENFORCE，信箱裡尚未點擊的舊連結會直接失效；此為單一權威來源，不留兩套寫法。
  const verifyUrl = `${process.env.API_URL || 'https://api.redrocktaiwan.com'}/members/verify-email/${token}`;

  const lang = normLang(cur.preferredLang);
  return sendEmail({
    to: email,
    subject: L(lang, '【紅石攀岩】請驗證您的 Email', '[RedRock] Please verify your email', '【RedRock】メールアドレスの認証をお願いします'),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '紅石攀岩 RedRock', 'RedRock Climbing Gym', 'RedRock クライミングジム')}</h2>
        <p>${HELLO(lang, name)}</p>
        <p>${L(lang, '感謝您註冊紅石攀岩會員！請點擊下方按鈕完成 Email 驗證：', 'Thank you for joining RedRock! Please click the button below to verify your email:', 'RedRockにご登録いただきありがとうございます。下のボタンをクリックして、メールアドレスを認証してください。')}</p>
        <a href="${verifyUrl}" style="display:inline-block;margin:20px 0;padding:12px 28px;background:#8B1A1A;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold">
          ${L(lang, '✉ 驗證 Email', '✉ Verify email', '✉ メールアドレスを認証')}
        </a>
        <p style="color:#999;font-size:12px">
          ${L(lang, '按鈕點不開嗎？請複製下方網址貼到瀏覽器開啟：', 'Button not working? Copy the link below into your browser:', 'ボタンが開けない場合は、下のURLをコピーしてブラウザに貼り付けてください：')}<br>
          <a href="${verifyUrl}" style="color:#8B1A1A;word-break:break-all">${verifyUrl}</a>
        </p>
        <p style="color:#999;font-size:12px">${L(lang, '此連結 24 小時內有效。若非本人操作請忽略此信。', 'This link is valid for 24 hours. If you did not do this, please ignore this email.', 'このリンクの有効期限は24時間です。お心当たりがない場合は、このメールを無視してください。')}</p>
      </div>
    `,
  });
};

// ── 課程通知 ─────────────────────────────────────────────────────
const sendCourseNotification = async (memberEmail, memberName, courseName, sessionDate, sessionTime, gymName) => {
  return sendEmail({
    to: memberEmail,
    subject: `【紅石攀岩】課程提醒：${courseName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">課程提醒</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>您有一堂課程即將開始：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>課程：</strong>${esc(courseName)}</div>
          <div><strong>日期：</strong>${esc(sessionDate)}</div>
          <div><strong>時間：</strong>${esc(sessionTime)}</div>
          <div><strong>場館：</strong>${esc(gymName)}</div>
        </div>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 分期付款提醒 ──────────────────────────────────────────────────
const sendInstallmentReminder = async (memberEmail, memberName, itemName, amount, dueDate) => {
  const lang = (await langByEmail(memberEmail)) || 'zh';
  return sendEmail({
    to: memberEmail,
    subject: L(lang, `【紅石攀岩】分期付款提醒 - ${itemName}`, `[RedRock] Installment payment reminder - ${itemName}`, `【RedRock】分割払いのお知らせ - ${itemName}`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '分期付款提醒', 'Installment Payment Reminder', '分割払いのお知らせ')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, '您有一筆分期付款即將到期：', 'You have an installment payment coming due:', '分割払いの支払期限が近づいています：')}</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>${L(lang, '項目：', 'Item: ', '項目：')}</strong>${esc(itemName)}</div>
          <div><strong>${L(lang, '金額：', 'Amount: ', '金額：')}</strong>NT$${esc(amount)}</div>
          <div><strong>${L(lang, '到期日：', 'Due date: ', '支払期限：')}</strong>${esc(dueDate)}</div>
        </div>
        <p>${L(lang, '請至館方完成繳款，謝謝。', 'Please complete the payment at the gym. Thank you.', 'ジムでお支払いをお願いいたします。')}</p>
        ${FOOT(lang)}
      </div>
    `,
  });
};

// ── 分期逾期管理員通知 ────────────────────────────────────────────
const sendInstallmentOverdueAlert = async (adminEmail, overdueList) => {
  const rows = overdueList.map(o =>
    `<tr><td style="padding:6px">${esc(o.memberName)}</td><td style="padding:6px">${esc(o.itemName)}</td><td style="padding:6px">NT$${esc(o.amount)}</td><td style="padding:6px">${esc(o.dueDate)}</td></tr>`
  ).join('');
  return sendEmail({
    to: adminEmail,
    subject: `【紅石攀岩】${overdueList.length} 筆分期付款逾期`,
    html: `
      <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
        <h2 style="color:#A32D2D">分期付款逾期通知</h2>
        <p>以下 ${overdueList.length} 筆分期付款已逾期：</p>
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead><tr style="background:#FBF5F5">
            <th style="padding:8px;text-align:left">會員</th>
            <th style="padding:8px;text-align:left">項目</th>
            <th style="padding:8px;text-align:left">金額</th>
            <th style="padding:8px;text-align:left">到期日</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `,
  });
};

// ── 分期：會員到期前提醒（物件參數，含期數）──────────────────────
const sendInstallmentDueReminder = async ({ email, memberName, itemName, seq, totalSeq, amount, dueDate }) => {
  const lang = (await langByEmail(email)) || 'zh';
  return sendEmail({
    to: email,
    subject: L(lang, `【紅石攀岩】分期第 ${seq}/${totalSeq} 期即將到期 - ${itemName}`, `[RedRock] Installment ${seq}/${totalSeq} is due soon - ${itemName}`, `【RedRock】分割払い第${seq}/${totalSeq}回の期限が近づいています - ${itemName}`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '分期付款到期提醒', 'Installment Due Reminder', '分割払いの期限のお知らせ')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, '您有一筆分期付款即將到期，請於到期日前完成繳款：', 'You have an installment payment coming due. Please pay before the due date:', '分割払いの支払期限が近づいています。期限までにお支払いください：')}</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>${L(lang, '項目：', 'Item: ', '項目：')}</strong>${esc(itemName)}</div>
          <div><strong>${L(lang, '期數：', 'Installment: ', '回数：')}</strong>${L(lang, `第 ${esc(seq)} / ${esc(totalSeq)} 期`, `${esc(seq)} of ${esc(totalSeq)}`, `第${esc(seq)} / ${esc(totalSeq)}回`)}</div>
          <div><strong>${L(lang, '金額：', 'Amount: ', '金額：')}</strong>NT$${esc(Number(amount).toLocaleString())}</div>
          <div><strong>${L(lang, '到期日：', 'Due date: ', '支払期限：')}</strong>${esc(dueDate)}</div>
        </div>
        <p>${L(lang, '逾期未繳將暫停入場資格，請至櫃檯或線上完成繳款，謝謝。', 'If payment is overdue, your entry eligibility will be suspended. Please pay at the front desk or online. Thank you.', '期限を過ぎると入場資格が停止されます。フロントまたはオンラインでお支払いください。')}</p>
        ${FOOT(lang)}
      </div>
    `,
  });
};

// ── 工作坊保證金繳交提醒（隊員價專屬，2026-09-08 起新增）────────────
const sendWorkshopDepositReminder = async (to, { cc, memberName, itemName, sessionDate, sessionTime, amount } = {}) => {
  const lang = (await langByEmail(to)) || 'zh';
  return sendEmail({
    to, cc,
    subject: L(lang, `【紅石攀岩】保證金繳交提醒 - ${itemName}`, `[RedRock] Deposit payment reminder - ${itemName}`, `【RedRock】保証金のお支払いのお知らせ - ${itemName}`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '保證金繳交提醒', 'Deposit Payment Reminder', '保証金のお支払いのお知らせ')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, '提醒您報名的活動尚有保證金未繳交，請於開課前完成繳費（現場現金即可）：', 'A deposit is still unpaid for the event you registered for. Please pay before it starts (cash on site is fine):', 'お申し込みのイベントの保証金がまだお支払いいただけていません。開始前にお支払いください（当日現金でも可）：')}</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>${L(lang, '活動：', 'Event: ', 'イベント：')}</strong>${esc(itemName)}</div>
          ${sessionDate ? `<div><strong>${L(lang, '時間：', 'Time: ', '日時：')}</strong>${esc(sessionDate)}${sessionTime ? ' ' + esc(sessionTime) : ''}</div>` : ''}
          <div><strong>${L(lang, '保證金：', 'Deposit: ', '保証金：')}</strong>NT$${esc(Number(amount).toLocaleString())}</div>
        </div>
        <p>${L(lang, '報到後由現場工作人員確認並退還（未出席將沒收保證金），謝謝。', 'After you check in, on-site staff will confirm and refund it (the deposit is forfeited if you do not attend). Thank you.', 'チェックイン後、現場のスタッフが確認して返金します（欠席の場合は保証金は返金されません）。')}</p>
        ${FOOT(lang)}
      </div>
    `,
  });
};

// ── 分期：會員逾期通知（物件參數，含期數）────────────────────────
const sendInstallmentOverdueNotice = async ({ email, memberName, itemName, seq, totalSeq, amount, dueDate }) => {
  const lang = (await langByEmail(email)) || 'zh';
  return sendEmail({
    to: email,
    subject: L(lang, `【紅石攀岩】分期第 ${seq}/${totalSeq} 期已逾期 - ${itemName}`, `[RedRock] Installment ${seq}/${totalSeq} is overdue - ${itemName}`, `【RedRock】分割払い第${seq}/${totalSeq}回が期限切れです - ${itemName}`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#A32D2D">${L(lang, '分期付款逾期通知', 'Installment Overdue Notice', '分割払い期限超過のお知らせ')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, '您的分期付款已逾期，<strong>入場資格已暫停</strong>，請儘速完成繳款以恢復：', 'Your installment payment is overdue and <strong>your entry eligibility has been suspended</strong>. Please pay as soon as possible to restore it:', '分割払いが期限を過ぎているため、<strong>入場資格が停止されています</strong>。お支払いが完了すると回復します：')}</p>
        <div style="background:#FCEBEB;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>${L(lang, '項目：', 'Item: ', '項目：')}</strong>${esc(itemName)}</div>
          <div><strong>${L(lang, '期數：', 'Installment: ', '回数：')}</strong>${L(lang, `第 ${esc(seq)} / ${esc(totalSeq)} 期`, `${esc(seq)} of ${esc(totalSeq)}`, `第${esc(seq)} / ${esc(totalSeq)}回`)}</div>
          <div><strong>${L(lang, '金額：', 'Amount: ', '金額：')}</strong>NT$${esc(Number(amount).toLocaleString())}</div>
          <div><strong>${L(lang, '原到期日：', 'Original due date: ', '元の支払期限：')}</strong>${esc(dueDate)}</div>
        </div>
        <p>${L(lang, '請至櫃檯或線上完成繳款，繳清後即可恢復入場，謝謝。', 'Please pay at the front desk or online. Once it is paid in full, your entry is restored. Thank you.', 'フロントまたはオンラインでお支払いください。完済後、入場が再開できます。')}</p>
        ${FOOT(lang)}
      </div>
    `,
  });
};

// ── 體驗課程確認信（試上 kind==='trial' 另走專屬內容，2026-09-07）───────────
// 試上與一般體驗雖共用 experienceBookings 集合，但性質不同：試上是「特定課程單堂體驗」、
// 單人報名、保險自理；一般體驗是「不限課程的多人抱石體驗」、依人數計費、保費含在總額內——
// 沿用同一份內容會漏掉課程名稱、且誤植「保險已含」的說法（試上其實保險自理），故分開處理。
const sendExperienceBookingConfirmation = async (memberEmail, memberName, booking, cc) => {
  const gymName = booking.gymId === 'gym-hsinchu' ? '新竹館' : '士林館';
  if (booking.kind === 'trial') {
    return sendEmail({
      to: memberEmail,
      cc: cc || undefined,
      subject: '【紅石攀岩】試上預約確認',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
          <h2 style="color:#8B1A1A">試上預約確認</h2>
          <p>親愛的 ${esc(memberName)}，</p>
          <p>您報名的<strong>「${esc(booking.courseName || '')}」</strong>試上已確認收款！</p>
          <div style="background:#E6F4EB;border-radius:8px;padding:16px;margin:16px 0">
            <div><strong>課程：</strong>${esc(booking.courseName || '')}</div>
            <div><strong>日期：</strong>${esc(booking.bookingDate)}</div>
            <div><strong>時間：</strong>${esc(booking.bookingTime)}</div>
            <div><strong>場館：</strong>${gymName}</div>
            <div><strong>試上費：</strong>NT$${Number(booking.totalFee || 0).toLocaleString()}</div>
          </div>
          <p style="font-size:13px;color:#666">試上為常態課程單堂體驗，<strong>保險請自行投保</strong>，費用不含在試上費之中。</p>
          <p>期待與您見面！如有疑問請聯繫館方。</p>
          <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
        </div>
      `,
    });
  }
  return sendEmail({
    to: memberEmail,
    cc: cc || undefined,
    subject: '【紅石攀岩】體驗課程預約確認',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">體驗課程預約確認</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>您的體驗課程預約已確認收款！</p>
        <div style="background:#E6F4EB;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>日期：</strong>${esc(booking.bookingDate)}</div>
          <div><strong>時間：</strong>${esc(booking.bookingTime)}</div>
          <div><strong>場館：</strong>${gymName}</div>
          <div><strong>人數：</strong>${esc(booking.numParticipants)} 人</div>
        </div>
        <p>期待與您見面！如有疑問請聯繫館方。</p>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 體驗課程「報名收到 / 繳費通知」（報名當下寄；含應繳金額＋該館匯款帳號；cc 該館）──
// 應繳＝booking.totalFee（級距價格「已含保險」，不另加收）。
// 每位入場體驗的人都需要有個人的會員資料（帳號當天入館比對用）——依參加者生日組成
// （全成人／全未成年／成年+未成年混合）分三種措辭，未成年需家長代建「家庭成員」、成年需各自註冊。
// 只依生日判斷，不論訪客(guest)或已登入會員預約，皆一體適用（多人預約時其他參加者未必都已有帳號）。
const buildAttendeeProfileReminder = (participants) => {
  const list = Array.isArray(participants) ? participants : [];
  const n = list.length;
  if (!n) return '';
  const minorCount = list.filter(p => isMinor(p?.birthday)).length;
  const adultCount = n - minorCount;
  let body;
  if (minorCount === 0) {
    body = `提醒您：這次預約共 ${n} 人，<strong>每一位入場體驗的人都需要有個人的會員資料</strong>，館方當天入館時才能對應到已完成付款的預約紀錄。麻煩每位參加者都個別至 app.redrocktaiwan.com 註冊會員帳號（不是由一人代表註冊即可），姓名、生日請務必填寫正確。另外，帳號流程中有一段安全墜落測驗影片，請務必從頭以正常速度觀看、不要快轉跳看，也不要切換全螢幕播放，否則觀看進度會卡住、無法完成簽署。`;
  } else if (adultCount === 0) {
    body = `提醒您：這次預約共 ${n} 位小朋友，<strong>每一位入場體驗的小朋友都需要有個人資料</strong>，館方當天入館時才能對應到已完成付款的預約紀錄。由於小朋友沒有手機號碼無法自行註冊，請家長先至 app.redrocktaiwan.com 建立一個主帳號，再以「新增家庭成員」的方式，把每位小朋友的個人資料分別建立進去（姓名、生日務必填寫正確）。另外，帳號流程中有一段安全墜落測驗影片，請務必從頭以正常速度觀看、不要快轉跳看，也不要切換全螢幕播放，否則觀看進度會卡住、無法完成簽署。`;
  } else {
    body = `提醒您：這次預約共 ${n} 人，<strong>每一位入場體驗的人（含大人與小朋友）都需要有個人資料</strong>，館方當天入館時才能對應到已完成付款的預約紀錄。成年的參加者請個別至 app.redrocktaiwan.com 註冊會員帳號；小朋友沒有手機號碼無法自行註冊，請由家長在自己帳號中以「新增家庭成員」的方式，把小朋友的個人資料建立進去。姓名、生日都務必填寫正確。另外，帳號流程中有一段安全墜落測驗影片，請務必從頭以正常速度觀看、不要快轉跳看，也不要切換全螢幕播放，否則觀看進度會卡住、無法完成簽署。`;
  }
  return `
        <div style="background:#FFF9EC;border:1px solid #E8D5A0;border-radius:8px;padding:16px;margin:12px 0;font-size:13px;line-height:1.9;color:#5A4826">
          ${body}
        </div>`;
};

// booking.kind==='trial' 走專屬內容（2026-09-07，同 sendExperienceBookingConfirmation 分支原則）：
// 加課程名稱、單一試上費（不套一般體驗的人數×單價與保險加總）、繳費期限（trial 有明確 deadline，
// 逾期名額會釋出）；只有訪客（無帳號）試上才顯示「請註冊會員」提醒，已登入會員/選定子女報名時
// 本就已有帳號，顯示會很奇怪。
const sendExperienceBookingReceived = async (memberEmail, memberName, booking, { bank, cc, insuranceFee = 175, deadline } = {}) => {
  const gymName = booking.gymId === 'gym-hsinchu' ? '新竹館' : '士林館';
  const money = (n) => `NT$${Number(n || 0).toLocaleString()}`;
  const bankBlock = bank ? `
        <div style="background:#FBF5F5;border:1px solid #E8D5D5;border-radius:8px;padding:16px;margin:12px 0">
          <div style="font-weight:600;color:#8B1A1A;margin-bottom:6px">匯款帳號（${gymName}）</div>
          <div><strong>銀行：</strong>${esc(bank.bankName || '')} ${esc(bank.branch || '')}</div>
          <div><strong>帳號：</strong>${esc(bank.account || '')}</div>
          <div><strong>戶名：</strong>${esc(bank.accountName || '')}</div>
        </div>` : '';
  if (booking.kind === 'trial') {
    const deadlineText = deadline ? require('dayjs')(deadline).format('MM/DD HH:mm') : '';
    const attendeeReminderBlock = booking.isGuest ? buildAttendeeProfileReminder(booking.participants) : '';
    return sendEmail({
      to: memberEmail,
      cc: cc || undefined,
      subject: '【紅石攀岩】試上預約成功，請完成匯款',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
          <h2 style="color:#8B1A1A">試上預約成功</h2>
          <p>親愛的 ${esc(memberName)}，</p>
          <p>已收到您報名的<strong>「${esc(booking.courseName || '')}」</strong>試上，請於${deadlineText ? `<strong> ${deadlineText} 前</strong>` : ' <strong>期限內</strong>'}完成匯款；館方確認收款後將再寄出正式確認信，逾期名額將釋出。</p>
          <div style="background:#F7F3F3;border-radius:8px;padding:16px;margin:16px 0">
            <div><strong>課程：</strong>${esc(booking.courseName || '')}</div>
            <div><strong>日期：</strong>${esc(booking.bookingDate)}</div>
            <div><strong>時間：</strong>${esc(booking.bookingTime)}</div>
            <div><strong>場館：</strong>${gymName}</div>
          </div>
          <div style="background:#FFF6E9;border:1px solid #E0C08A;border-radius:8px;padding:16px;margin:12px 0">
            <div style="font-size:16px;color:#8B1A1A"><strong>應繳試上費：${money(booking.totalFee)}</strong></div>
          </div>
          <p style="font-size:13px;color:#666">試上為常態課程單堂體驗，<strong>保險請自行投保</strong>，費用不含在試上費之中。</p>
          ${attendeeReminderBlock}
          ${bankBlock}
          <p style="font-size:13px;color:#666">匯款後請保留末五碼，或回覆本信告知，以利館方核對收款。</p>
          <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
        </div>
      `,
    });
  }
  const total = Number(booking.totalFee) || 0;
  const nP = Number(booking.numParticipants) || 0;
  const insTotal = nP * insuranceFee; // 保險費（已含在 total 內，僅標示）
  const attendeeReminderBlock = buildAttendeeProfileReminder(booking.participants);
  return sendEmail({
    to: memberEmail,
    cc: cc || undefined,
    subject: '【紅石攀岩】體驗課程預約成功，請完成匯款',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">體驗課程預約成功</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>已收到您的體驗課程預約，請於 <strong>3 日內完成匯款</strong>；館方確認收款後將再寄出正式確認信。</p>
        <div style="background:#F7F3F3;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>日期：</strong>${esc(booking.bookingDate)}</div>
          <div><strong>時間：</strong>${esc(booking.bookingTime)}</div>
          <div><strong>場館：</strong>${gymName}</div>
          <div><strong>人數：</strong>${esc(nP)} 人</div>
        </div>
        <div style="background:#FFF6E9;border:1px solid #E0C08A;border-radius:8px;padding:16px;margin:12px 0">
          <div style="font-size:16px;color:#8B1A1A"><strong>應繳總額：${money(total)}</strong></div>
          <div style="font-size:12px;color:#666;margin-top:3px">（${esc(nP)} 人 × 每人 ${money(nP ? Math.round(total / nP) : 0)}，費用已含保險 ${money(insTotal)}）</div>
        </div>
        ${attendeeReminderBlock}
        ${bankBlock}
        <p style="font-size:13px;color:#666">匯款後請保留末五碼，或回覆本信告知，以利館方核對收款。</p>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 報名（課程／工作坊／比賽）通知信 ──────────────────────────────
const REG_GYM_LABEL = { 'gym-hsinchu': '新竹館', 'gym-shilin': '士林館' };
const REG_GYM_LABEL_L = { en: { 'gym-hsinchu': 'Hsinchu', 'gym-shilin': 'Shilin' }, ja: { 'gym-hsinchu': '新竹店', 'gym-shilin': '士林店' } };
const regGym = (lang, gymId) => (lang === 'zh' ? REG_GYM_LABEL[gymId] : (REG_GYM_LABEL_L[lang] || {})[gymId]) || '';
// 報名類型（呼叫端傳中文「課程／工作坊／比賽」）
const REG_TYPE_L = { '課程': { en: 'Course', ja: 'コース' }, '工作坊': { en: 'Workshop', ja: 'ワークショップ' }, '比賽': { en: 'Competition', ja: '大会' } };
const regType = (lang, label) => (lang === 'zh' ? label : ((REG_TYPE_L[label] || {})[lang] || label));
const REG_WD = ['日', '一', '二', '三', '四', '五', '六'];
const REG_WD_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// 單一場次顯示：07/26（日）14:30–16:00（用 Date.UTC 算星期，避免時區位移）
const fmtRegSession = (s, lang = 'zh') => {
  const [y, m, d] = String(s.date || '').split('-').map(Number);
  const dow = (y && m && d) ? new Date(Date.UTC(y, m - 1, d)).getUTCDay() : null;
  const wd = dow == null ? '' : (lang === 'en' ? REG_WD_EN[dow] : REG_WD[dow]);
  const md = (m && d) ? `${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}` : (s.date || '');
  const time = s.startTime ? `${s.startTime}${s.endTime ? `–${s.endTime}` : ''}` : '';
  const wdText = wd ? (lang === 'en' ? ` (${wd})` : `（${wd}）`) : '';
  return `${md}${wdText}${time ? ` ${time}` : ''}`.trim();
};
// 場次清單區塊（sessions＝[{date,startTime,endTime,cancelled?}]，已排序）
// 2026-09-07：支援已停課場次——整梯完整場次都列出（含已停課），已停課的紅字標「（停課）」；
// 標頭堂數只算未停課的（=course.totalSessions 語意），不含已停課那幾堂。
const regSessionsBlock = (sessions, lang = 'zh') => {
  if (!Array.isArray(sessions) || !sessions.length) return '';
  const validCount = sessions.filter(s => !s.cancelled).length;
  const cancelledMark = L(lang, '（停課）', ' (cancelled)', '（休講）');
  const rows = sessions.map(s => s.cancelled
    ? `<div style="color:#C0392B">${esc(fmtRegSession(s, lang))}${cancelledMark}</div>`
    : `<div>${esc(fmtRegSession(s, lang))}</div>`
  ).join('');
  const countLabel = validCount < sessions.length
    ? L(lang, `共 ${validCount} 堂，不含已停課場次`, `${validCount} session${validCount === 1 ? '' : 's'} in total, not counting cancelled sessions`, `全${validCount}回（休講の回は含みません）`)
    : L(lang, `共 ${validCount} 堂`, `${validCount} session${validCount === 1 ? '' : 's'} in total`, `全${validCount}回`);
  return `
        <div style="background:#F7F3F3;border-radius:8px;padding:16px;margin:12px 0;font-size:13px;line-height:1.9;text-align:left">
          <div style="font-weight:600;color:#8B1A1A;margin-bottom:6px">${L(lang, `課程場次（${countLabel}）`, `Sessions (${countLabel})`, `開講日程（${countLabel}）`)}</div>
          ${rows}
        </div>`;
};

// 報名收到 → 請完成繳費（transfer 且有 bank 才顯示匯款帳號；cash 顯示櫃檯繳費；bank=null 不顯示帳號）
// installmentInfo：{firstAmount, totalAmount, totalPeriods} — 有分期時 fee 傳入的已是「第一期」金額，
// 這裡只是額外標明全期總額，避免會員誤以為 fee 就是全部要繳清的金額
const sendRegistrationReceived = async (to, { cc, typeLabel, memberName, itemName, gymId, fee, paymentMethod, bank, sessions, installmentInfo, attachments, lang: langIn } = {}) => {
  const lang = langIn || (await langByEmail(to)) || 'zh';
  const gymName = regGym(lang, gymId);
  const typeText = regType(lang, typeLabel);
  const money = MONEY;
  const isTransfer = paymentMethod === 'transfer';
  const hasFee = Number(fee) > 0;
  const payBlock = hasFee ? `
        <div style="background:#FFF6E9;border:1px solid #E0C08A;border-radius:8px;padding:16px;margin:12px 0">
          <div style="font-size:16px;color:#8B1A1A"><strong>${L(lang, `應繳金額${installmentInfo ? '（簽約當下・第1期）' : ''}：`, `Amount due${installmentInfo ? ' (at signing · installment 1)' : ''}: `, `お支払い金額${installmentInfo ? '（契約時・第1回）' : ''}：`)}${money(fee)}</strong></div>
          ${installmentInfo ? `<div style="font-size:12px;color:#666;margin-top:2px">${L(lang, `此課程為分期付款，共 ${installmentInfo.totalPeriods} 期，全期總額 ${money(installmentInfo.totalAmount)}，其餘各期將於到期時另行通知`, `This course is paid in installments (${installmentInfo.totalPeriods} in total, total ${money(installmentInfo.totalAmount)}). We will notify you of the remaining installments when they fall due.`, `このコースは分割払いです（全${installmentInfo.totalPeriods}回、総額${money(installmentInfo.totalAmount)}）。残りの回は期限が近づいたら別途ご連絡します。`)}</div>` : ''}
          <div style="font-size:13px;color:#666;margin-top:4px">${isTransfer ? L(lang, '請於 3 日內完成轉帳匯款', 'Please complete the bank transfer within 3 days', '3日以内にお振り込みください') : L(lang, '請至櫃檯完成繳費', 'Please pay at the front desk', 'フロントでお支払いください')}</div>
        </div>` : '';
  const bankBlock = (isTransfer && bank) ? `
        <div style="background:#FBF5F5;border:1px solid #E8D5D5;border-radius:8px;padding:16px;margin:12px 0">
          <div style="font-weight:600;color:#8B1A1A;margin-bottom:6px">${L(lang, `匯款帳號（${gymName}）`, `Bank account (${gymName})`, `振込口座（${gymName}）`)}</div>
          <div><strong>${L(lang, '銀行：', 'Bank: ', '銀行：')}</strong>${esc(bank.bankName || '')} ${esc(bank.branch || '')}</div>
          <div><strong>${L(lang, '帳號：', 'Account no.: ', '口座番号：')}</strong>${esc(bank.account || '')}</div>
          <div><strong>${L(lang, '戶名：', 'Account holder: ', '口座名義：')}</strong>${esc(bank.accountName || '')}</div>
        </div>` : '';
  // 2026-09-07：課程報名（週課，非工作坊）附課程服務同意書 PDF——不再另外獨立寄送，直接附於本信。
  const contractNote = (Array.isArray(attachments) && attachments.length)
    ? `<p style="font-size:13px;color:#666">${L(lang, '附件為本次報名之課程服務同意書 PDF（依報名資訊自動產生），請妥善保存。', 'Attached is the Course Service Agreement PDF for this registration (generated automatically from your registration details). Please keep it safe. The PDF is in Chinese.', '添付は今回のお申し込みのコースサービス同意書PDFです（お申し込み情報から自動作成）。大切に保管してください。PDFは中国語です。')}</p>`
    : '';
  const typeTitle = L(lang, `${esc(typeLabel)}報名成功`, `${esc(typeText)} registration received`, `${esc(typeText)}のお申し込みを受け付けました`);
  const gymParen = gymName ? L(lang, `（${gymName}）`, ` (${gymName})`, `（${gymName}）`) : '';
  return sendEmail({
    to, cc: (cc && cc.length) ? cc : undefined,
    subject: L(lang, `【紅石攀岩】${typeLabel}報名成功${hasFee ? '，請完成繳費' : ''}`, `[RedRock] ${typeText} registration received${hasFee ? ' – please complete payment' : ''}`, `【RedRock】${typeText}のお申し込みを受け付けました${hasFee ? '（お支払いをお願いします）' : ''}`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${typeTitle}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, `已收到您的${esc(typeLabel)}報名：<strong>「${esc(itemName)}」</strong>${gymParen}。${(isTransfer && hasFee) ? '館方確認收款後將再寄出確認信。' : ''}`, `We have received your ${esc(typeText)} registration: <strong>“${esc(itemName)}”</strong>${gymParen}. ${(isTransfer && hasFee) ? 'We will send a confirmation email once the gym confirms your payment.' : ''}`, `${esc(typeText)}のお申し込みを受け付けました：<strong>「${esc(itemName)}」</strong>${gymParen}。${(isTransfer && hasFee) ? 'ジムが入金を確認しましたら、確認メールをお送りします。' : ''}`)}</p>
        ${regSessionsBlock(sessions, lang)}${payBlock}${bankBlock}
        ${(isTransfer && bank) ? `<p style="font-size:13px;color:#666">${L(lang, '匯款後請保留末五碼，或於「我的課程／我的比賽」上傳，以利館方核對。', 'After transferring, please keep the last 5 digits of your transfer account, or upload them under “My Courses / My Competitions”, so the gym can verify your payment.', 'お振り込み後は、口座の下5桁を控えておくか、「マイコース／マイ大会」にアップロードしてください。ジムでの確認がスムーズになります。')}</p>` : ''}
        ${contractNote}
        ${FOOT(lang)}
      </div>
    `,
    attachments: (Array.isArray(attachments) && attachments.length) ? attachments : undefined,
  });
};

// 報名確認 → 已收款；extraNoticeHtml 供運動按摩等額外注意事項
const sendRegistrationConfirmed = async (to, { cc, typeLabel, memberName, itemName, gymId, extraNoticeHtml, sessions, lang: langIn } = {}) => {
  const lang = langIn || (await langByEmail(to)) || 'zh';
  const gymName = regGym(lang, gymId);
  const typeText = regType(lang, typeLabel);
  const gymParen = gymName ? L(lang, `（${gymName}）`, ` (${gymName})`, `（${gymName}）`) : '';
  return sendEmail({
    to, cc: (cc && cc.length) ? cc : undefined,
    subject: L(lang, `【紅石攀岩】${typeLabel}報名確認`, `[RedRock] ${typeText} registration confirmed`, `【RedRock】${typeText}のお申し込みが確定しました`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, `${esc(typeLabel)}報名確認`, `${esc(typeText)} Registration Confirmed`, `${esc(typeText)}のお申し込み確定`)}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, `您的${esc(typeLabel)} <strong>「${esc(itemName)}」</strong>${gymParen} 已<strong>確認收款</strong>！`, `Your ${esc(typeText)} <strong>“${esc(itemName)}”</strong>${gymParen} — <strong>payment confirmed</strong>!`, `${esc(typeText)}<strong>「${esc(itemName)}」</strong>${gymParen}の<strong>入金を確認しました</strong>！`)}</p>
        ${regSessionsBlock(sessions, lang)}${extraNoticeHtml || ''}
        <p>${L(lang, '期待與您見面！如有疑問請聯繫館方。', 'We look forward to seeing you! Please contact the gym if you have any questions.', 'お会いできるのを楽しみにしています！ご不明な点はジムまでお問い合わせください。')}</p>
        ${FOOT(lang)}
      </div>
    `,
  });
};

// 運動按摩預約成功（2026-11-09）：費用直接交給按摩師，館方不收款；報名當下一次寄出場次、金額、付款說明與注意事項
const sendMassageRegistered = async (to, { cc, memberName, itemName, gymId, fee, sessions, extraNoticeHtml } = {}) => {
  const gymName = REG_GYM_LABEL[gymId] || '';
  const money = (n) => `NT$${Number(n || 0).toLocaleString()}`;
  return sendEmail({
    to, cc: (cc && cc.length) ? cc : undefined,
    subject: '【紅石攀岩】運動按摩預約成功',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">運動按摩預約成功</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>已收到您的運動按摩預約：<strong>「${esc(itemName)}」</strong>${gymName ? `（${gymName}）` : ''}。</p>
        ${regSessionsBlock(sessions)}
        ${Number(fee) > 0 ? `<div style="background:#FFF6E9;border:1px solid #E0C08A;border-radius:8px;padding:16px;margin:12px 0">
          <div style="font-size:16px;color:#8B1A1A"><strong>費用：${money(fee)}</strong></div>
          <div style="font-size:13px;color:#666;margin-top:4px">請於按摩當天<strong>直接將費用交給按摩師</strong>（現金），紅石僅協助預約登記，不代收費用。</div>
        </div>` : ''}
        ${extraNoticeHtml || ''}
        <p>期待與您見面！如有疑問請聯繫館方。</p>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// 課程服務同意書（合約）PDF——報名完成後（僅週課，非工作坊/體驗）自動寄送，附件為簽署後的合約 PDF
const sendCourseContractPdf = async ({ to, cc, memberName, courseName, pdfBuffer, lang: langIn }) => {
  const lang = langIn || (await langByEmail(to)) || 'zh';
  return sendEmail({
    to, cc: (cc && cc.length) ? cc : undefined,
    subject: L(lang, `【紅石攀岩】${courseName} 課程服務同意書`, `[RedRock] ${courseName} – Course Service Agreement`, `【RedRock】${courseName} コースサービス同意書`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '課程服務同意書', 'Course Service Agreement', 'コースサービス同意書')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, `附件為您報名「<strong>${esc(courseName)}</strong>」的課程服務同意書 PDF（依報名資訊自動產生），請妥善保存，如有疑問請聯繫館方。`, `Attached is the Course Service Agreement PDF for your registration for “<strong>${esc(courseName)}</strong>” (generated automatically from your registration details). Please keep it safe, and contact the gym if you have any questions. The PDF is in Chinese.`, `添付は「<strong>${esc(courseName)}</strong>」へのお申し込みに基づくコースサービス同意書PDFです（お申し込み情報から自動作成）。大切に保管してください。ご不明な点はジムまでお問い合わせください。PDFは中国語です。`)}</p>
        ${FOOT(lang)}
      </div>
    `,
    attachments: [{
      filename: `課程服務同意書_${courseName}.pdf`,
      content: pdfBuffer.toString('base64'),
    }],
  });
};

// 定期票服務同意書（合約）PDF——買定期票(buy_pass)/線上續約(pass_renewal)完成後自動寄送
const sendPassContractPdf = async ({ to, cc, memberName, passTypeName, pdfBuffer, lang: langIn }) => {
  const lang = langIn || (await langByEmail(to)) || 'zh';
  return sendEmail({
    to, cc: (cc && cc.length) ? cc : undefined,
    subject: L(lang, `【紅石攀岩】${passTypeName} 定期票服務同意書`, `[RedRock] ${passTypeName} – Pass Service Agreement`, `【RedRock】${passTypeName} チケットサービス同意書`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '定期票服務同意書', 'Pass Service Agreement', 'チケットサービス同意書')}</h2>
        <p>${HELLO(lang, memberName)}</p>
        <p>${L(lang, `附件為您購買/續約「<strong>${esc(passTypeName)}</strong>」的定期票服務同意書 PDF（依交易資訊自動產生），請妥善保存，如有疑問請聯繫館方。`, `Attached is the Pass Service Agreement PDF for your purchase/renewal of “<strong>${esc(passTypeName)}</strong>” (generated automatically from your transaction details). Please keep it safe, and contact the gym if you have any questions. The PDF is in Chinese.`, `添付は「<strong>${esc(passTypeName)}</strong>」のご購入／更新に基づくチケットサービス同意書PDFです（取引情報から自動作成）。大切に保管してください。ご不明な点はジムまでお問い合わせください。PDFは中国語です。`)}</p>
        ${FOOT(lang)}
      </div>
    `,
    attachments: [{
      filename: `定期票服務同意書_${passTypeName}.pdf`,
      content: pdfBuffer.toString('base64'),
    }],
  });
};

// ── 家長 Waiver 簽署連結 ─────────────────────────────────────────
const sendParentWaiverLink = async (memberId, memberName, parentEmail, parentName, token) => {
  const url = `${CLIENT_URL}/waiver/parent/${token}`;
  // 語言：先看家長信箱對應的會員偏好；沒有就用未成年會員本人的偏好
  const lang = (await langByEmail(parentEmail)) || (await langByMemberId(memberId)) || 'zh';
  return sendEmail({
    to: parentEmail,
    subject: L(lang, `【紅石攀岩】請完成 ${memberName} 的法定代理人簽署（風險安全聲明書＋墜落測驗同意書）`, `[RedRock] Please complete the legal guardian signature for ${memberName} (Liability Waiver + Fall Test Consent Form)`, `【RedRock】${memberName} さんの法定代理人の署名をお願いします（リスク・安全に関する同意書＋墜落テスト同意書）`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '紅石攀岩 RedRock', 'RedRock Climbing Gym', 'RedRock クライミングジム')}</h2>
        <p>${L(lang, `${esc(parentName || '法定代理人')} 您好，`, `Hello ${esc(parentName || 'legal guardian')},`, `${esc(parentName || '法定代理人')} 様`)}</p>
        <p>${L(lang, `未成年會員 <strong>${esc(memberName)}</strong> 已完成本人簽署，需法定代理人（家長）一同簽署 <strong>風險安全聲明書</strong> 與 <strong>墜落測驗同意書</strong> 才能生效。`, `The minor member <strong>${esc(memberName)}</strong> has signed. The legal guardian (parent) must also sign the <strong>Liability Waiver</strong> and the <strong>Fall Test Consent Form</strong> for them to take effect.`, `未成年の会員 <strong>${esc(memberName)}</strong> さんは本人の署名を完了しました。有効にするには、法定代理人（保護者）も <strong>リスク・安全に関する同意書</strong> と <strong>墜落テスト同意書</strong> に署名していただく必要があります。`)}</p>
        <p style="color:#666;font-size:13px">${L(lang, '點擊下方連結，於同一頁面簽一次名即可完成兩份文件。', 'Click the link below and sign once on the same page to complete both documents.', '下のリンクをクリックし、同じページで一度署名するだけで2つの書類が完了します。')}</p>
        <a href="${url}" style="display:inline-block;margin:20px 0;padding:12px 28px;background:#8B1A1A;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold">${L(lang, '前往簽署', 'Go to sign', '署名する')}</a>
        <p style="color:#999;font-size:12px">
          ${L(lang, '按鈕點不開嗎？請複製下方網址貼到瀏覽器開啟：', 'Button not working? Copy the link below into your browser:', 'ボタンが開けない場合は、下のURLをコピーしてブラウザに貼り付けてください：')}<br>
          <a href="${url}" style="color:#8B1A1A;word-break:break-all">${url}</a>
        </p>
        <p style="color:#999;font-size:12px">${L(lang, '此連結 72 小時內有效。若非本人操作請忽略此信。', 'This link is valid for 72 hours. If you did not expect this, please ignore this email.', 'このリンクの有効期限は72時間です。お心当たりがない場合は、このメールを無視してください。')}</p>
      </div>
    `,
  });
};

// ── 比賽報名法定代理人簽署連結（比賽 token 在 competitionRegistrations、專屬頁 /competitions/waiver/parent）──
const sendParentCompetitionWaiverLink = async ({ memberName, competitionName, parentEmail, parentName, token }) => {
  const url = `${CLIENT_URL}/competitions/waiver/parent/${token}`;
  const lang = (await langByEmail(parentEmail)) || 'zh';
  return sendEmail({
    to: parentEmail,
    subject: L(lang, `【紅石攀岩】請完成 ${memberName} 的法定代理人簽署（${competitionName} 比賽風險聲明書）`, `[RedRock] Please complete the legal guardian signature for ${memberName} (${competitionName} competition risk waiver)`, `【RedRock】${memberName} さんの法定代理人の署名をお願いします（${competitionName} 大会リスク同意書）`),
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">${L(lang, '紅石攀岩 RedRock', 'RedRock Climbing Gym', 'RedRock クライミングジム')}</h2>
        <p>${L(lang, `${esc(parentName || '法定代理人')} 您好，`, `Hello ${esc(parentName || 'legal guardian')},`, `${esc(parentName || '法定代理人')} 様`)}</p>
        <p>${L(lang, `未成年選手 <strong>${esc(memberName)}</strong> 已報名 <strong>${esc(competitionName)}</strong>，需法定代理人（家長／監護人）簽署比賽風險聲明書，報名才會生效。`, `The minor athlete <strong>${esc(memberName)}</strong> has registered for <strong>${esc(competitionName)}</strong>. The legal guardian (parent) must sign the competition risk waiver for the registration to take effect.`, `未成年の選手 <strong>${esc(memberName)}</strong> さんが <strong>${esc(competitionName)}</strong> に申し込みました。申し込みを有効にするには、法定代理人（保護者）に大会のリスク同意書へ署名していただく必要があります。`)}</p>
        <a href="${url}" style="display:inline-block;margin:20px 0;padding:12px 28px;background:#8B1A1A;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold">${L(lang, '前往簽署', 'Go to sign', '署名する')}</a>
        <p style="color:#999;font-size:12px">
          ${L(lang, '按鈕點不開嗎？請複製下方網址貼到瀏覽器開啟：', 'Button not working? Copy the link below into your browser:', 'ボタンが開けない場合は、下のURLをコピーしてブラウザに貼り付けてください：')}<br>
          <a href="${url}" style="color:#8B1A1A;word-break:break-all">${url}</a>
        </p>
        <p style="color:#999;font-size:12px">${L(lang, '此連結 72 小時內有效。若非本人操作請忽略此信。', 'This link is valid for 72 hours. If you did not expect this, please ignore this email.', 'このリンクの有効期限は72時間です。お心当たりがない場合は、このメールを無視してください。')}</p>
      </div>
    `,
  });
};

// ── 舊版相容介面 ─────────────────────────────────────────────────
const sendInstallmentReminders = async () => {
  console.log('[Email] sendInstallmentReminders called (stub)');
  return { reminderSent: 0, overdueSent: 0, adminNotified: 0 };
};

// 裝置驗證碼（員工/站台新裝置登入 OTP；效期 10 分鐘）
const sendDeviceVerificationCode = async (email, name, code) => {
  return sendEmail({
    to: email,
    subject: '【紅石攀岩】新裝置登入驗證碼',
    html: `<p>${esc(name || '')} 您好，</p>
<p>您正在新的裝置上登入紅石攀岩館系統，驗證碼：</p>
<p style="font-size:28px;font-weight:700;letter-spacing:6px;">${esc(code)}</p>
<p>驗證碼 10 分鐘內有效。若非您本人操作，請忽略此信並通知管理員。</p>`,
  });
};

const sendTrialCancelledNotice = async ({ email, cc, gymLabel, memberName, courseName, bookingDate, bookingTime, paid, refundAmount }) => {
  const displayName = `${gymLabel ? `【${gymLabel}】` : ''}${courseName || ''}`;
  const paidBlock = paid
    ? `<div><strong>已繳試上費：</strong>NT$${esc(Number(refundAmount || 0).toLocaleString())}</div>`
    : '';
  const actionLine = paid
    ? `本場試上費 <strong>NT$${esc(Number(refundAmount || 0).toLocaleString())} 將全額退還</strong>（館方因素取消，不收手續費）。請至櫃檯辦理退費，或改約其他試上場次。`
    : `您可洽櫃檯改約其他試上場次。`;
  return sendEmail({
    to: email,
    cc: cc || undefined,
    subject: `【紅石攀岩】課程試上取消通知 － ${displayName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">課程試上取消通知</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>很抱歉，您報名的課程試上因故取消該場次，造成不便敬請見諒：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0">
          <div><strong>課程：</strong>${esc(displayName)}</div>
          <div><strong>原上課日期：</strong>${esc(bookingDate || '')}${bookingTime ? ' ' + esc(bookingTime) : ''}</div>
          ${paidBlock}
        </div>
        <p>${actionLine}</p>
        <p>如需辦理退費或改約，請聯繫櫃檯：</p>
        <div style="background:#F7F3F3;border-radius:8px;padding:12px 16px;margin:8px 0 16px">
          <div><strong>新竹館：</strong>03-6686635</div>
          <div><strong>士林館：</strong>02-28837591</div>
        </div>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 比賽報名資料異動通知（館方人工更正組別/榮譽參賽等欄位後，系統寄信告知會員）─────────
const sendCompetitionRegistrationModified = async (to, { memberName, competitionName, oldDivisionName, newDivisionName, isHonorary }) => {
  const divisionChanged = oldDivisionName && newDivisionName && oldDivisionName !== newDivisionName;
  return sendEmail({
    to,
    subject: `【紅石攀岩】報名資料異動通知－${competitionName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">報名資料異動通知</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>您報名的 <strong>「${esc(competitionName)}」</strong>，館方已為您更新以下資料：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8">
          ${divisionChanged ? `<div>組別：${esc(oldDivisionName)} → <strong>${esc(newDivisionName)}</strong></div>` : ''}
          ${isHonorary ? `<div>參賽身分：<strong>榮譽參賽</strong></div>` : ''}
        </div>
        <p>如對此異動有任何疑問，請聯繫館方。</p>
        <p style="color:#999;font-size:12px">紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 問題諮詢：館方回覆後通知提問會員 ─────────
const sendInquiryReplyNotice = async (to, { memberName, subject, reply }) => {
  return sendEmail({
    to,
    subject: `【紅石攀岩】您的提問已有回覆－${subject}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">問題諮詢回覆通知</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>您的提問 <strong>「${esc(subject)}」</strong> 館方已回覆：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8;white-space:pre-wrap">${esc(reply)}</div>
        <p>您也可以登入會員 App，在「問題諮詢」查看完整對話或再次提問：</p>
        <p><a href="${esc(CLIENT_URL)}/member/inquiries" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">前往查看</a></p>
        <p style="color:#999;font-size:12px">此為系統自動發送的信件，請勿直接回覆。紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 問題諮詢：會員提問／再次提問時提醒管理者（固定收件信箱，環境變數 INQUIRY_ALERT_EMAILS 可覆寫，逗號分隔）─────────
const INQUIRY_ALERT_DEFAULT = 'wanghh63@hotmail.com';
const sendInquiryAdminAlert = async ({ memberName, memberPhone, gymId, subject, content, isFollowup }) => {
  const to = (process.env.INQUIRY_ALERT_EMAILS || INQUIRY_ALERT_DEFAULT).split(',').map(x => x.trim()).filter(Boolean);
  if (!to.length) return null;
  const gymLabel = REG_GYM_LABEL[gymId] || gymId || '';
  return sendEmail({
    to,
    subject: `【紅石攀岩】會員${isFollowup ? '再次' : ''}提問：${subject}`,
    html: `
      <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">會員${isFollowup ? '再次' : ''}提問</h2>
        <p>${esc(memberName)}${memberPhone ? `（${esc(memberPhone)}）` : ''}${gymLabel ? `　相關場館：${esc(gymLabel)}` : ''}</p>
        <p>標題：<strong>${esc(subject)}</strong></p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8;white-space:pre-wrap">${esc(content)}</div>
        <p>請至員工端「待辦事項」回覆：</p>
        <p><a href="https://staff.redrocktaiwan.com" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">前往員工端</a></p>
        <p style="color:#999;font-size:12px">此為系統自動發送的提醒信，請勿直接回覆。</p>
      </div>
    `,
  });
};

// ── 休館停課：單堂停課後通知學員（正取學員＝已發補課券；補課學員＝補課券已還原）─────────
const sendCourseClosureNotice = async ({ email, memberName, gymId, courseName, date, startTime, endTime, voucher, expiresAt }) => {
  const gymLabel = REG_GYM_LABEL[gymId] || '';
  const displayName = `${gymLabel ? `【${gymLabel}】` : ''}${courseName || ''}`;
  const timeText = startTime ? `${startTime}${endTime ? '～' + endTime : ''}` : '';
  const exp = expiresAt ? require('dayjs')(expiresAt).format('YYYY/MM/DD') : '';
  const voucherLine = voucher === 'restored'
    ? `您原先預約此堂的<strong>補課券已退回</strong>${exp ? `（補課期限至 ${esc(exp)}）` : ''}，請至會員 App 重新選擇補課場次。`
    : `本堂不會扣除您的上課堂數，系統已為您<strong>發放 1 張補課券</strong>${exp ? `（補課期限至 ${esc(exp)}）` : ''}，請至會員 App「我的課程」選擇補課場次。`;
  return sendEmail({
    to: email,
    subject: `【紅石攀岩】課程停課通知 － ${displayName} ${date || ''}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">課程停課通知</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>因館方營運因素（休館或營業時間調整），以下課程該堂停課，造成不便敬請見諒：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8">
          <div><strong>課程：</strong>${esc(displayName)}</div>
          <div><strong>停課日期：</strong>${esc(date || '')}${timeText ? ' ' + esc(timeText) : ''}</div>
        </div>
        <p>${voucherLine}</p>
        <p><a href="${esc(CLIENT_URL)}/member/courses" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">前往我的課程</a></p>
        <div style="background:#F7F3F3;border-radius:8px;padding:12px 16px;margin:8px 0 16px">
          <div><strong>新竹館：</strong>03-6686635</div>
          <div><strong>士林館：</strong>02-28837591</div>
        </div>
        <p style="color:#999;font-size:12px">此為系統自動發送的信件，請勿直接回覆。紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

// ── 館方贈送定期票：通知會員（不寫贈送原因，那是內部紀錄）─────────────────────
const sendPassGiftNotice = async ({ email, memberName, passTypeName, scope, targetGymId, gymId, startDate, endDate, credits, lang, thanksEn }) => {
  if (lang === 'en') {
    const gymEn = { 'gym-hsinchu': 'Hsinchu', 'gym-shilin': 'Shilin' };
    const scopeEn = scope === 'shared'
      ? 'Valid at both gyms (Hsinchu and Shilin)'
      : `Valid at the ${gymEn[targetGymId] || gymEn[gymId] || 'designated'} gym only`;
    return sendEmail({
      to: email,
      subject: `[RedRock Climbing] A gift from us: ${passTypeName}`,
      html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">🎁 A gift pass for you</h2>
        <p>Dear ${esc(memberName)},</p>
        ${thanksEn ? `<p>${esc(thanksEn)}</p>` : ''}
        <p>We have activated a pass on your account. We hope to see you climbing soon!</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8">
          <div><strong>Pass:</strong> ${esc(passTypeName)}</div>
          <div><strong>Where:</strong> ${esc(scopeEn)}</div>
          <div><strong>Valid:</strong> ${esc(startDate)} – ${esc(endDate)}</div>
        </div>
        <p>Just show the entry QR code in the RedRock member app when you arrive; the pass is applied automatically, with no extra charge.</p>
        <p><a href="${esc(CLIENT_URL)}/member/passes" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">View my pass</a></p>
        <div style="background:#F7F3F3;border-radius:8px;padding:12px 16px;margin:8px 0 16px">
          <div><strong>Hsinchu:</strong> +886-3-668-6635</div>
          <div><strong>Shilin:</strong> +886-2-2883-7591</div>
        </div>
        <p style="color:#999;font-size:12px">This is an automated system email. Please do not reply. RedRock | redrocktaiwan.com</p>
      </div>`,
    });
  }
  const scopeText = scope === 'shared'
    ? '全館通用（新竹館、士林館皆可使用）'
    : `僅限${REG_GYM_LABEL[targetGymId] || REG_GYM_LABEL[gymId] || '指定場館'}使用`;
  const validText = credits != null && credits !== ''
    ? `${esc(startDate)} 起，共 ${esc(String(credits))} 次（效期至 ${esc(endDate)}）`
    : `${esc(startDate)} ～ ${esc(endDate)}`;
  return sendEmail({
    to: email,
    subject: `【紅石攀岩】您獲贈一張定期票：${passTypeName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">🎁 您獲贈一張定期票</h2>
        <p>親愛的 ${esc(memberName)}，</p>
        <p>紅石攀岩館已為您開通一張定期票，歡迎多多來攀岩：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8">
          <div><strong>票種：</strong>${esc(passTypeName)}</div>
          <div><strong>使用範圍：</strong>${esc(scopeText)}</div>
          <div><strong>有效期間：</strong>${validText}</div>
        </div>
        <p>到館時直接出示會員 App 的入場 QR 碼即可，系統會自動使用這張定期票，不需另外付費。</p>
        <p><a href="${esc(CLIENT_URL)}/member/passes" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">查看我的定期票</a></p>
        <div style="background:#F7F3F3;border-radius:8px;padding:12px 16px;margin:8px 0 16px">
          <div><strong>新竹館：</strong>03-6686635</div>
          <div><strong>士林館：</strong>02-28837591</div>
        </div>
        <p style="color:#999;font-size:12px">此為系統自動發送的信件，請勿直接回覆。紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};


// 帶課教練通知信：學員請假／銷假／補課／取消補課／新報名時寄給該堂教練（與員工端「通知」頁同步）
const sendCoachCourseNotice = async (to, { coachName, title, body }) => {
  const STAFF_URL = process.env.STAFF_APP_URL || 'https://staff.redrocktaiwan.com';
  return sendEmail({
    to,
    subject: `【紅石攀岩】帶課通知：${title}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
        <h2 style="color:#8B1A1A">帶課通知：${esc(title)}</h2>
        <p>${esc(coachName)} 您好，您帶的課程有異動：</p>
        <div style="background:#FBF5F5;border-radius:8px;padding:16px;margin:16px 0;line-height:1.8;white-space:pre-wrap">${esc(body)}</div>
        <p>可登入員工端，在「值班月曆」查看您的課程與學員名單：</p>
        <p><a href="${esc(STAFF_URL)}/staff/schedule" style="display:inline-block;background:#8B1A1A;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">前往值班月曆</a></p>
        <p style="color:#999;font-size:12px">此為系統自動發送的信件，請勿直接回覆。紅石攀岩 RedRock | redrocktaiwan.com</p>
      </div>
    `,
  });
};

module.exports = {
  esc,
  normLang, L, langByEmail, langByMemberId, // 信件語言輔助（見檔案上方「信件語言」說明）
  sendPassGiftNotice,
  sendCourseClosureNotice, // HTML 跳脫（供各路由組信件時共用）
  sendEmail,
  sendInquiryReplyNotice,
  sendInquiryAdminAlert,
  sendEmailVerification,
  sendCourseNotification,
  sendInstallmentReminder,
  sendInstallmentOverdueAlert,
  sendInstallmentDueReminder,
  sendInstallmentOverdueNotice,
  sendWorkshopDepositReminder,
  sendExperienceBookingConfirmation,
  sendExperienceBookingReceived,
  sendRegistrationReceived,
  sendRegistrationConfirmed,
  sendMassageRegistered,
  sendInstallmentReminders,
  sendParentWaiverLink,
  sendParentCompetitionWaiverLink,
  sendDeviceVerificationCode,
  sendTrialCancelledNotice,
  sendCompetitionRegistrationModified,
  sendCourseContractPdf,
  sendCoachCourseNotice,
  sendPassContractPdf,
};
