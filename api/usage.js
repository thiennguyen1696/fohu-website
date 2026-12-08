// Trả về số ảnh/video người dùng đã đăng, đồng thời đồng bộ nhắc gia hạn/hết hạn gói và xử lý tự hủy gói an toàn.
const { init } = require('./_admin');
const { verify, plan, countPosts } = require('./_lib');
const { syncPlanMedia, processUserExpiry, sendDailyRenewReminder } = require('./_planMedia');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const a = await verify(req);
    if (!a) return res.status(401).json({ error: 'auth' });

    const action = String((req.body && req.body.action) || '');
    if (action === 'syncPlan') {
      const { db, admin } = init();
      const uDoc = await db.doc(`users/${a.uid}`).get();
      if (!uDoc.exists) return res.status(200).json({ ok: true, status: 'ok' });
      const u = uDoc.data() || {};
      const nowMs = Date.now();
      const untilMs = u.planUntil && u.planUntil.toMillis ? u.planUntil.toMillis() : 0;
      if (u.plan && u.plan !== 'free' && untilMs > 0) {
        if (untilMs <= nowMs) {
          const r = await processUserExpiry(db, admin, uDoc, nowMs);
          return res.status(200).json({ ok: true, status: 'expired', ...r });
        }
        const r = await sendDailyRenewReminder(db, admin, uDoc, nowMs);
        return res.status(200).json({ ok: true, status: r.sent ? 'reminded' : 'ok', ...r });
      }
      return res.status(200).json({ ok: true, status: 'ok' });
    }

    if (action === 'cancelPlan') {
      const { db, admin } = init();
      const uref = db.doc(`users/${a.uid}`);
      const uDoc = await uref.get();
      if (!uDoc.exists) return res.status(404).json({ error: 'notfound' });
      const u = uDoc.data() || {};
      if (!u.plan || u.plan === 'free') return res.status(200).json({ ok: true, plan: 'free', hiddenCount: 0 });
      const del = admin.firestore.FieldValue.delete();
      const ts = admin.firestore.FieldValue.serverTimestamp();
      await uref.update({ plan: 'free', planUntil: del, lastRenewNotifDay: del });
      const media = await syncPlanMedia(db, admin, a.uid, 'free');
      await db.collection(`users/${a.uid}/notifs`).add({
        type: 'plan',
        plan: 'free',
        hiddenCount: media.totalHidden,
        read: false,
        at: ts,
      });
      return res.status(200).json({ ok: true, plan: 'free', hiddenCount: media.totalHidden, media });
    }

    const p = await plan(a), ym = new Date().toISOString().slice(0, 7);
    const v = await countPosts(a, true);
    const out = { videos: v.n, photos: null, monthPhotos: null }; // Premium: ảnh không giới hạn nên không cần đếm
    if (p === 'free') { const all = await countPosts(a, false); out.photos = all.n - v.n + all.x; }
    else if (p === 'standard') {
      const [m, mv] = await Promise.all([countPosts(a, false, ym), countPosts(a, true, ym)]);
      out.monthPhotos = m.n - mv.n + m.x;
    }
    res.status(200).json(out);
  } catch (e) {
    console.error('usage', e);
    res.status(500).json({ error: 'server' });
  }
};
