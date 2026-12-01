// Quản lý đăng ký nhận thông báo đẩy (FCM Web Push) và gửi thông báo theo sự kiện / khu vực.
const crypto = require('crypto');
const { init, describe } = require('./_admin');
const { verify } = require('./_lib');
const { sendPush } = require('./_push');

const ID = /^[A-Za-z0-9_-]{6,128}$/;
const ALLOWED_TYPES = new Set(['mention', 'comment', 'like', 'follow', 'inbox', 'order', 'apply', 'closed', 'review']);
const LIMIT = { n: 60, ms: 10 * 60 * 1000 };
const hits = new Map();

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex').slice(0, 24);

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET' && req.query && req.query.config === '1') {
      return res.status(200).json({ vapidKey: process.env.FCM_VAPID_KEY || '' });
    }
    if (req.method === 'GET' && req.query && req.query.check === '1') {
      const out = {
        FCM_VAPID_KEY: !!process.env.FCM_VAPID_KEY,
        FIREBASE_SERVICE_ACCOUNT: !!process.env.FIREBASE_SERVICE_ACCOUNT,
        info: describe(),
      };
      try {
        init();
        out.adminInit = 'ok';
      } catch (e) {
        out.adminInit = String(e.message).slice(0, 100);
      }
      return res.status(200).json(out);
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const a = await verify(req);
    if (!a) return res.status(401).json({ error: 'auth' });

    const { db, admin } = init();
    const ts = admin.firestore.FieldValue.serverTimestamp();
    const b = req.body || {};
    const action = String(b.action || '');

    if (action === 'subscribe') {
      const token = String(b.token || '').trim();
      if (token.length < 20 || token.length > 500) return res.status(400).json({ error: 'token' });
      const hash = tokenHash(token);
      const batch = db.batch();
      batch.set(db.doc(`users/${a.uid}/pushTokens/${hash}`), {
        token,
        ua: String(req.headers['user-agent'] || '').slice(0, 160),
        updatedAt: ts,
      });
      batch.set(db.doc(`users/${a.uid}`), { hasPush: true }, { merge: true });
      await batch.commit();
      return res.status(200).json({ ok: true });
    }

    if (action === 'unsubscribe') {
      const token = String(b.token || '').trim();
      if (token.length >= 20 && token.length <= 500) {
        await db.doc(`users/${a.uid}/pushTokens/${tokenHash(token)}`).delete();
      } else {
        const snap = await db.collection(`users/${a.uid}/pushTokens`).limit(20).get();
        if (!snap.empty) {
          const batch = db.batch();
          snap.docs.forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      }
      const rem = await db.collection(`users/${a.uid}/pushTokens`).limit(1).get();
      if (rem.empty) await db.doc(`users/${a.uid}`).set({ hasPush: false }, { merge: true });
      return res.status(200).json({ ok: true });
    }

    if (action === 'notify') {
      const type = String(b.type || '');
      if (!ALLOWED_TYPES.has(type)) return res.status(400).json({ error: 'type' });
      const to = [...new Set((Array.isArray(b.to) ? b.to : []).filter((u) => typeof u === 'string' && ID.test(u) && u !== a.uid))].slice(0, 10);
      if (!to.length) return res.status(200).json({ ok: true, sent: 0 });

      const now = Date.now();
      const arr = (hits.get(a.uid) || []).filter((t) => now - t < LIMIT.ms);
      if (arr.length >= LIMIT.n) return res.status(429).json({ error: 'rate' });
      arr.push(now);
      hits.set(a.uid, arr);
      if (hits.size > 5000) hits.clear();

      const r = await sendPush(db, admin, {
        uids: to,
        type,
        title: String(b.title || 'FOHU').slice(0, 100),
        body: String(b.body || '').slice(0, 200),
        url: String(b.url || '/').slice(0, 120),
        tag: String(b.tag || type).slice(0, 64),
      });
      return res.status(200).json({ ok: true, sent: r.sent });
    }

    if (action === 'order_area') {
      const orderId = String(b.orderId || '');
      if (!ID.test(orderId)) return res.status(400).json({ error: 'orderId' });
      const os = await db.doc(`orders/${orderId}`).get();
      if (!os.exists) return res.status(404).json({ error: 'notfound' });
      const order = os.data();
      if (order.uid !== a.uid) return res.status(403).json({ error: 'forbidden' });
      const province = String(order.province || '').trim();
      if (!province) return res.status(200).json({ ok: true, notified: 0 });

      const us = await db.collection('users').where('areas', 'array-contains', province).limit(500).get();
      const uids = us.docs.map((d) => d.id).filter((uid) => uid !== a.uid);
      if (!uids.length) return res.status(200).json({ ok: true, notified: 0 });

      const titleText = String(order.title || '').slice(0, 80);
      for (let i = 0; i < uids.length; i += 400) {
        const batch = db.batch();
        uids.slice(i, i + 400).forEach((uid) => {
          batch.set(db.collection(`users/${uid}/notifs`).doc(), {
            type: 'order_area',
            from: a.uid,
            orderId,
            province,
            text: titleText,
            read: false,
            at: ts,
          });
        });
        await batch.commit();
      }

      await sendPush(db, admin, {
        uids,
        type: 'order_area',
        title: `Đơn hàng mới tại ${province}`,
        body: titleText || 'Có khách hàng đang tìm đối tác trong khu vực của bạn',
        url: '/orders',
        tag: `order_${orderId}`,
      });
      return res.status(200).json({ ok: true, notified: uids.length });
    }

    return res.status(400).json({ error: 'action' });
  } catch (e) {
    console.error('push', e);
    return res.status(500).json({ error: 'server' });
  }
};
