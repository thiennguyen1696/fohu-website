// Tiện ích gửi thông báo đẩy FCM (Web Push) cho người dùng đã đăng ký thiết bị.
// Kiểm tra tùy chọn notifPrefs trên hồ sơ người dùng trước khi gửi và tự dọn token chết.
const PREF_KEY = {
  mention: 'mention',
  comment: 'comment',
  inbox: 'inbox',
  order_area: 'order_area',
  order: 'order_area',
  apply: 'order_area',
  closed: 'order_area',
  review: 'order_area',
  like: 'social',
  follow: 'social',
  system: 'system',
  plan: 'system',
  plan_remind: 'system',
  plan_expired: 'system',
  kyc: 'system',
};

const DEAD_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

async function sendPush(db, admin, { uids, type = 'system', title = 'FOHU', body = '', url = '/', tag = '' }) {
  try {
    const cleanUids = [...new Set((uids || []).filter((u) => typeof u === 'string' && u.length > 0))].slice(0, 500);
    if (!cleanUids.length) return { sent: 0 };

    const prefKey = PREF_KEY[type] || 'system';
    const allowedUids = [];

    for (let i = 0; i < cleanUids.length; i += 100) {
      const chunk = cleanUids.slice(i, i + 100);
      const userSnaps = await db.getAll(...chunk.map((uid) => db.doc(`users/${uid}`)));
      userSnaps.forEach((snap, idx) => {
        if (!snap.exists) return;
        const prefs = snap.data().notifPrefs;
        if (prefs && prefs[prefKey] === false) return;
        allowedUids.push(chunk[idx]);
      });
    }
    if (!allowedUids.length) return { sent: 0 };

    const tokenEntries = [];
    for (let i = 0; i < allowedUids.length; i += 25) {
      const chunk = allowedUids.slice(i, i + 25);
      const snaps = await Promise.all(
        chunk.map((uid) => db.collection(`users/${uid}/pushTokens`).limit(10).get())
      );
      snaps.forEach((snap, idx) => {
        const uid = chunk[idx];
        snap.docs.forEach((d) => {
          const tok = d.data().token;
          if (typeof tok === 'string' && tok.length >= 20) {
            tokenEntries.push({ uid, docId: d.id, token: tok });
          }
        });
      });
    }
    if (!tokenEntries.length) return { sent: 0 };

    const safeTitle = String(title || 'FOHU').slice(0, 100);
    const safeBody = String(body || '').slice(0, 200);
    const safeUrl = String(url || '/');
    const safeTag = String(tag || type || 'fohu').slice(0, 64);

    let sent = 0;
    const deadRefs = [];
    const messaging = admin.messaging();

    for (let i = 0; i < tokenEntries.length; i += 500) {
      const batch = tokenEntries.slice(i, i + 500);
      const resp = await messaging.sendEachForMulticast({
        tokens: batch.map((x) => x.token),
        data: {
          title: safeTitle,
          body: safeBody,
          url: safeUrl,
          tag: safeTag,
          type: String(type || 'system'),
        },
        webpush: {
          headers: { Urgency: 'high' },
          notification: {
            title: safeTitle,
            body: safeBody,
            icon: '/icon-192.png',
            badge: '/fohu-icon.png',
            tag: safeTag,
          },
          fcmOptions: { link: safeUrl },
        },
      });
      sent += resp.successCount || 0;
      (resp.responses || []).forEach((r, idx) => {
        if (!r.success && r.error && DEAD_CODES.has(r.error.code)) {
          const item = batch[idx];
          deadRefs.push(db.doc(`users/${item.uid}/pushTokens/${item.docId}`));
        }
      });
    }

    for (let i = 0; i < deadRefs.length; i += 400) {
      const b = db.batch();
      deadRefs.slice(i, i + 400).forEach((ref) => b.delete(ref));
      await b.commit().catch(() => {});
    }

    return { sent };
  } catch (e) {
    console.error('sendPush', e);
    return { sent: 0 };
  }
}

module.exports = { sendPush, PREF_KEY };
