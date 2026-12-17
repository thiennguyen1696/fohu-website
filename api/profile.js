// Hồ sơ công khai: cho phép xem trang cá nhân qua liên kết chia sẻ / mã QR mà không cần đăng nhập.
const { init } = require('./_admin');

const ID = /^[A-Za-z0-9_-]{6,128}$/;
const UN = /^[a-z0-9_.]{3,20}$/;
const msOf = (v) => (v && v.toMillis ? v.toMillis() : 0);

module.exports = async (req, res) => {
  try {
    if (req.method !== 'GET') return res.status(405).json({ error: 'method' });
    const { db } = init();
    let uid = String(req.query?.uid || '').trim();
    const rawUn = String(req.query?.username || '').trim().replace(/^@/, '').toLowerCase();

    if (!uid && rawUn) {
      if (!UN.test(rawUn)) return res.status(400).json({ error: 'username' });
      const us = await db.doc(`usernames/${rawUn}`).get();
      if (!us.exists) return res.status(404).json({ error: 'notfound' });
      uid = us.data().uid || '';
    }
    if (!ID.test(uid)) return res.status(400).json({ error: 'uid' });

    const uDoc = await db.doc(`users/${uid}`).get();
    if (!uDoc.exists) return res.status(404).json({ error: 'notfound' });
    const u = uDoc.data() || {};
    const paid = (u.plan || 'free') !== 'free';

    const user = {
      uid,
      name: u.name || 'Thành viên FOHU',
      username: u.username || '',
      av: u.av || '',
      cover: u.cover || u.coverUrl || '',
      bio: u.bio || '',
      plan: u.plan || 'free',
      kyc: !!u.kyc,
      skills: Array.isArray(u.skills) ? u.skills.slice(0, 3) : [],
      province: u.province || '',
      hl: Array.isArray(u.hl) ? u.hl : [],
      ...(paid ? { phone: u.phone || '', addr: u.addr || '' } : {}),
    };

    const [f1, f2, pSnap, rSnap] = await Promise.all([
      db.collection('follows').where('to', '==', uid).count().get().catch(() => null),
      db.collection('follows').where('from', '==', uid).count().get().catch(() => null),
      db.collection('posts').where('uid', '==', uid).limit(150).get().catch(() => null),
      db.collection('reviews').where('to', '==', uid).limit(50).get().catch(() => null),
    ]);

    const fc = {
      f: f1 ? f1.data().count : 0,
      g: f2 ? f2.data().count : 0,
    };

    const posts = (pSnap ? pSnap.docs : []).filter((d) => (d.data() || {}).hiddenByPlan !== true).map((d) => {
      const p = d.data() || {};
      return {
        id: d.id, uid: p.uid, cap: p.cap || '',
        img: p.img || '', thumb: p.thumb || '', imgs: Array.isArray(p.imgs) ? p.imgs : undefined,
        video: p.video || '', hasVideo: !!p.hasVideo,
        loc: p.loc || '', locAddr: p.locAddr || '', locId: p.locId || '', feel: p.feel || null,
        likedBy: Array.isArray(p.likedBy) ? p.likedBy : [],
        views: Number(p.views || 0), reach: Number(p.reach || 0), views3s: Number(p.views3s || 0),
        an: user.name, aa: user.av, aun: user.username,
        atMs: msOf(p.at),
      };
    }).sort((a, b) => b.atMs - a.atMs);

    const rawReviews = (rSnap ? rSnap.docs : []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
    const fromUids = [...new Set(rawReviews.map((r) => r.from).filter(Boolean))];
    const fromUsers = {};
    if (fromUids.length) {
      const refs = fromUids.slice(0, 50).map((id) => db.doc(`users/${id}`));
      const docs = await db.getAll(...refs).catch(() => []);
      docs.forEach((d) => {
        if (d.exists) {
          const x = d.data() || {};
          fromUsers[d.id] = { name: x.name || '', av: x.av || '', username: x.username || '', plan: x.plan || 'free' };
        }
      });
    }
    const reviews = rawReviews.map((r) => ({
      id: r.id, from: r.from, stars: r.stars, criteria: r.criteria || null,
      text: r.text || '', imgs: Array.isArray(r.imgs) ? r.imgs : [], atMs: msOf(r.at),
    })).sort((a, b) => b.atMs - a.atMs);

    res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=30');
    return res.status(200).json({ user, fc, posts, reviews, fromUsers });
  } catch (e) {
    console.error('profile', e);
    return res.status(500).json({ error: 'server' });
  }
};
