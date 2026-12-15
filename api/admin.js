// Trang quản trị: duyệt hồ sơ xác minh đối tác, quản lý người dùng, thanh toán, hỗ trợ.
// Chỉ 2 tài khoản quản trị cố định dưới đây mới được phép truy cập.
const { init } = require('./_admin');
const { verify, s3 } = require('./_lib');
const { PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const crypto = require('crypto');
const { activate } = require('./_pay');
const { sendPush } = require('./_push');
const { syncPlanMedia } = require('./_planMedia');

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');

const ADMIN_EMAILS = ['fohumedia@gmail.com', 'thien.nguyen1696@gmail.com'];
const isProtectedEmail = (em) => !!em && ADMIN_EMAILS.includes(String(em).toLowerCase().trim());
const isAdmin = (a) => !!a && !!a.email && a.emailVerified && isProtectedEmail(a.email);
const ID = /^[A-Za-z0-9_-]{6,128}$/;

async function delRefs(db, refs) {
  for (let i = 0; i < refs.length; i += 400) {
    const b = db.batch();
    refs.slice(i, i + 400).forEach((r) => b.delete(r));
    await b.commit();
  }
}
async function delSub(db, colRef) {
  while (true) {
    const s = await colRef.limit(300).get();
    if (s.empty) break;
    await delRefs(db, s.docs.map((d) => d.ref));
  }
}
async function delQuery(db, q, onEach) {
  let total = 0;
  while (true) {
    const s = await q.limit(300).get();
    if (s.empty) break;
    if (onEach) for (const d of s.docs) await onEach(d);
    await delRefs(db, s.docs.map((d) => d.ref));
    total += s.size;
  }
  return total;
}
async function delR2User(uid) {
  if (!process.env.R2_BUCKET) return 0;
  let total = 0;
  for (const p of ['images/', 'videos/', 'daily/', 'reviews/', 'orders/']) {
    let tok, pages = 0;
    try {
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: process.env.R2_BUCKET, Prefix: `${p}${uid}/`, ContinuationToken: tok }));
        const objs = (r.Contents || []).filter((o) => o && o.Key).map((o) => ({ Key: o.Key }));
        if (objs.length) {
          await s3.send(new DeleteObjectsCommand({ Bucket: process.env.R2_BUCKET, Delete: { Objects: objs } }));
          total += objs.length;
        }
        tok = r.IsTruncated ? r.NextContinuationToken : null;
      } while (tok && ++pages < 20);
    } catch (e) { /* bỏ qua lỗi dọn R2 */ }
  }
  return total;
}

// ===== Bảng điều khiển: số liệu tổng quan =====
const DAY = 864e5, VN = 7 * 3600e3;
const vnDay = (ms) => new Date(ms + VN).toISOString().slice(0, 10);
const cnt = async (q) => { try { return (await q.count().get()).data().count; } catch (e) { return null; } };
const msOf = (v) => (v && v.toMillis ? v.toMillis() : 0);

async function buildStats(db, admin) {
  const now = Date.now(), days = [];
  for (let i = 29; i >= 0; i--) days.push(vnDay(now - i * DAY));
  const idx = Object.fromEntries(days.map((d, i) => [d, i])), zero = () => days.map(() => 0);
  const TS = (ms) => admin.firestore.Timestamp.fromMillis(ms), col = (n) => db.collection(n);

  // Người dùng: lấy từ Firebase Authentication (chính xác hơn hồ sơ Firestore vì có cả tài khoản cũ)
  const signups = zero(); let users = 0, new7 = 0, new30 = 0, active7 = 0, active30 = 0;
  try {
    let tok, pages = 0;
    do {
      const r = await admin.auth().listUsers(1000, tok);
      for (const u of r.users) {
        users++;
        const c = Date.parse(u.metadata.creationTime || ''), l = Date.parse(u.metadata.lastRefreshTime || u.metadata.lastSignInTime || '');
        if (c >= now - 30 * DAY) { new30++; if (c >= now - 7 * DAY) new7++; const i = idx[vnDay(c)]; if (i !== undefined) signups[i]++; }
        if (l >= now - 30 * DAY) { active30++; if (l >= now - 7 * DAY) active7++; }
      }
      tok = r.pageToken;
    } while (tok && ++pages < 10);
  } catch (e) { users = null; }

  // Bài đăng theo ngày
  const posts = zero();
  try {
    const ps = await col('posts').where('at', '>=', TS(now - 30 * DAY)).select('at').limit(5000).get();
    ps.docs.forEach((d) => { const i = idx[vnDay(msOf(d.get('at')))]; if (i !== undefined) posts[i]++; });
  } catch (e) { /* bỏ qua */ }

  // Doanh thu từ các phiếu đã thanh toán
  const rev = zero(); let total = 0, month = 0, paidCount = 0;
  try {
    const m = vnDay(now).slice(0, 7);
    const pq = await col('payments').where('paidAt', '>=', TS(0)).select('amountPaid', 'paidAt').limit(5000).get();
    pq.docs.forEach((d) => {
      const amt = Number(d.get('amountPaid') || 0), t = msOf(d.get('paidAt')), day = vnDay(t);
      paidCount++; total += amt;
      if (day.slice(0, 7) === m) month += amt;
      if (t >= now - 30 * DAY) { const i = idx[day]; if (i !== undefined) rev[i] += amt; }
    });
  } catch (e) { /* bỏ qua */ }

  // Lưu lượng truy cập (do /api/track ghi theo ngày)
  const views = zero(), vis = zero();
  const agg = () => ({ views: 0, visitors: 0, newVisitors: 0, dev: {}, ref: {}, path: {}, auth: {} });
  const r7 = agg(), r30 = agg();
  const add = (A, x) => {
    A.views += x.views || 0; A.visitors += x.uv || 0; A.newVisitors += x.nv || 0;
    for (const k of ['dev', 'ref', 'path', 'auth']) for (const [n, v] of Object.entries(x[k] || {})) A[k][n] = (A[k][n] || 0) + v;
  };
  try {
    const sd = await db.getAll(...days.map((d) => db.doc(`stats/${d}`)));
    sd.forEach((s, i) => { const x = s.exists ? s.data() : {}; views[i] = x.views || 0; vis[i] = x.uv || 0; add(r30, x); if (i >= days.length - 7) add(r7, x); });
  } catch (e) { /* bỏ qua */ }

  const [postsN, comments, dailies, orders, oOpen, oFilled, oClosed, reviews, follows, kyc, tix, payPending, prem, std] = await Promise.all([
    cnt(col('posts')), cnt(db.collectionGroup('comments')), cnt(col('dailies').where('at', '>=', TS(now - DAY))),
    cnt(col('orders')), cnt(col('orders').where('status', '==', 'open')), cnt(col('orders').where('status', '==', 'filled')), cnt(col('orders').where('status', '==', 'closed')),
    cnt(col('reviews')), cnt(col('follows')), cnt(col('partnerRequests').where('status', '==', 'pending')),
    cnt(col('supportTickets').where('status', '==', 'new')), cnt(col('payments').where('status', '==', 'pending')),
    cnt(col('users').where('plan', '==', 'premium')), cnt(col('users').where('plan', '==', 'standard')),
  ]);
  const free = users == null ? null : Math.max(0, users - (prem || 0) - (std || 0));
  return {
    generatedAt: now,
    totals: { users, posts: postsN, comments, dailies, orders, ordersOpen: oOpen, ordersFilled: oFilled, ordersClosed: oClosed, reviews, follows,
      kycPending: kyc, ticketsNew: tix, paymentsPending: payPending, plans: { free, standard: std, premium: prem } },
    growth: { new7, new30, active7, active30 },
    series: { days, signups, posts, views, visitors: vis, revenue: rev },
    revenue: { month, total, paidCount },
    traffic: { r7, r30, today: { views: views[views.length - 1], visitors: vis[vis.length - 1] } },
  };
}

// Dung lượng R2 theo thư mục (đếm tối đa 20.000 tệp mỗi thư mục; vượt quá thì đánh dấu ước tính)
async function storageStats() {
  const out = {}; let truncated = false;
  for (const pre of ['images/', 'videos/', 'daily/', 'reviews/', 'orders/']) {
    let tok, n = 0, bytes = 0, pages = 0;
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket: process.env.R2_BUCKET, Prefix: pre, ContinuationToken: tok }));
      (r.Contents || []).forEach((o) => { n++; bytes += o.Size || 0; });
      tok = r.IsTruncated ? r.NextContinuationToken : undefined;
      if (tok && ++pages >= 20) { truncated = true; break; }
    } while (tok);
    out[pre.slice(0, -1)] = { n, bytes };
  }
  const total = out.images.bytes + out.videos.bytes + out.daily.bytes + out.reviews.bytes + out.orders.bytes;
  return { ...out, total, truncated, estUsd: Math.max(0, total / 1e9 - 10) * 0.015 };
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const a = await verify(req);
    if (!a) return res.status(401).json({ error: 'auth' });
    const { action, id, status, decision, reason } = req.body || {};
    if (action === 'me') return res.status(200).json({ admin: isAdmin(a) });
    if (!isAdmin(a)) return res.status(403).json({ error: 'forbidden' });

    const { db, admin } = init();
    const brief = (x, u) => ({ plan: x.plan, phone: x.phone, addr: x.addr, status: x.status, reason: x.reason || '',
      at: x.at && x.at.toMillis ? x.at.toMillis() : 0,
      user: { name: u.name, email: u.email, username: u.username, plan: u.plan, kyc: !!u.kyc } });

    if (action === 'list') {
      const st = ['pending', 'approved', 'rejected'].includes(status) ? status : 'pending';
      const snap = await db.collection('partnerRequests').where('status', '==', st).limit(50).get();
      const us = snap.empty ? [] : await db.getAll(...snap.docs.map((d) => db.doc(`users/${d.id}`)));
      const items = snap.docs.map((d, i) => ({ id: d.id, ...brief(d.data(), us[i].data() || {}) })).sort((p, q) => q.at - p.at);
      return res.status(200).json({ items });
    }

    if (action === 'payments') { // 40 phiếu thanh toán gần nhất (để đối soát)
      const snap = await db.collection('payments').orderBy('at', 'desc').limit(40).get();
      const us = snap.empty ? [] : await db.getAll(...snap.docs.map((d) => db.doc(`users/${d.data().uid}`)));
      const items = snap.docs.map((d, i) => { const x = d.data(), u = us[i].data() || {};
        return { id: d.id, plan: x.plan, amount: x.amount, status: x.status, at: x.at && x.at.toMillis ? x.at.toMillis() : 0,
          txId: x.txId || '', note: x.note || '', amountPaid: x.amountPaid || 0,
          user: { name: u.name, email: u.email, plan: u.plan } }; });
      return res.status(200).json({ items });
    }
    if (action === 'activate') { // kích hoạt tay khi đã thấy tiền về tài khoản nhưng webhook chưa chạy
      const code = String(req.body.code || '').toUpperCase();
      if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) return res.status(400).json({ error: 'code' });
      return res.status(200).json({ result: await activate(db, admin, code, { force: true }) });
    }

    if (action === 'migrate') { // chuyển ảnh base64 cũ trong Firestore sang R2, mỗi lần 6 mục
      const kind = req.body.kind === 'users' ? 'users' : 'posts', after = req.body.after;
      let q = db.collection(kind).orderBy(admin.firestore.FieldPath.documentId()).limit(6);
      if (after) q = q.startAfter(String(after));
      const snap = await q.get();
      const up = async (val, uid, tag) => {
        const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(val || '');
        if (!m) return null;
        const ext = m[1] === 'image/png' ? 'png' : m[1] === 'image/webp' ? 'webp' : 'jpg';
        const key = `images/${uid}/mig-${tag}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
        await s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key, Body: Buffer.from(m[2], 'base64'), ContentType: m[1], CacheControl: 'public, max-age=31536000, immutable' }));
        return `${process.env.R2_PUBLIC_URL}/${key}`;
      };
      const del = admin.firestore.FieldValue.delete();
      const uc = {};
      const userOf = async (id) => uc[id] || (uc[id] = ((await db.doc(`users/${id}`).get()).data() || {}));
      let moved = 0;
      for (const d of snap.docs) {
        const x = d.data(), upd = {};
        if (kind === 'posts') {
          const u = await up(x.img, x.uid || d.id, 'p');
          if (u) { upd.img = u; if (!x.thumb || String(x.thumb).startsWith('data:')) upd.thumb = u; }
          if (!('an' in x) && x.uid) { // ảnh chụp tên/ảnh tác giả để khách chưa đăng nhập vẫn thấy được
            const au = await userOf(x.uid);
            upd.an = au.name || '';
            if (/^https?:/.test(au.av || '')) upd.aa = au.av;
            if (au.username) upd.aun = au.username;
          }
        } else {
          // Ưu tiên trường mới (av/cover); chỉ dùng trường cũ (avatar/coverUrl) khi chưa có trường mới. Trường cũ luôn được dọn.
          const av = x.av ? await up(x.av, d.id, 'av') : await up(x.avatar, d.id, 'av');
          if (av) upd.av = av;
          if (x.avatar && (upd.av || x.av)) upd.avatar = del;
          const cv = x.cover ? await up(x.cover, d.id, 'cv') : await up(x.coverUrl, d.id, 'cv');
          if (cv) upd.cover = cv;
          if (x.coverUrl && (upd.cover || x.cover)) upd.coverUrl = del;
        }
        if (Object.keys(upd).length) { await d.ref.update(upd); moved++; }
      }
      return res.status(200).json({ scanned: snap.size, moved, next: snap.size < 6 ? null : snap.docs[snap.size - 1].id });
    }
    if (action === 'stats') return res.status(200).json(await buildStats(db, admin));
    if (action === 'storage') return res.status(200).json(await storageStats());
    if (action === 'tickets') { // 50 yêu cầu hỗ trợ gần nhất
      const snap = await db.collection('supportTickets').orderBy('at', 'desc').limit(50).get();
      return res.status(200).json({ items: snap.docs.map((d) => { const t = d.data();
        return { id: d.id, name: t.name, email: t.email, subject: t.subject, message: t.message, status: t.status, at: t.at && t.at.toMillis ? t.at.toMillis() : 0 }; }) });
    }

    if (action === 'orders') { // quản trị đơn hàng: liệt kê, lọc trạng thái/đánh dấu, tìm kiếm kèm thông tin chi tiết
      const rawQ = String(req.body.q || '').trim(), q = norm(rawQ);
      const fil = ['all', 'open', 'filled', 'closed', 'flagged'].includes(req.body.filter) ? req.body.filter : 'all';
      const snap = await db.collection('orders').orderBy('at', 'desc').limit(150).get();
      const uids = [...new Set(snap.docs.flatMap((d) => { const x = d.data() || {}; return [x.uid, x.partner].filter(Boolean); }))];
      const uMap = {};
      if (uids.length) {
        const us = await db.getAll(...uids.map((uid) => db.doc(`users/${uid}`)));
        us.forEach((s) => { if (s.exists) uMap[s.id] = s.data() || {}; });
      }
      const pvMap = {};
      if (!snap.empty) {
        const pvs = await db.getAll(...snap.docs.map((d) => db.doc(`orders/${d.id}/private/info`)));
        pvs.forEach((s, i) => { if (s.exists) pvMap[snap.docs[i].id] = s.data() || {}; });
      }
      const allItems = snap.docs.map((d) => {
        const x = d.data() || {}, u = uMap[x.uid] || {}, pt = x.partner ? (uMap[x.partner] || {}) : null, pv = pvMap[d.id] || {};
        return {
          id: d.id, uid: x.uid || '', title: x.title || pv.title || 'Đơn hàng', province: x.province || '', cname: x.cname || pv.name || '',
          status: x.status || 'open', applyCount: Number(x.applyCount || 0), imgs: Array.isArray(x.imgs) ? x.imgs : [],
          at: msOf(x.at), closedAt: msOf(x.closedAt), partner: x.partner || '',
          partnerName: pt ? (pt.name || '') : '', partnerUsername: pt ? (pt.username || '') : '',
          adminFlag: x.adminFlag || '', adminNote: x.adminNote || '',
          user: { name: u.name || '', email: u.email || '', username: u.username || '', plan: u.plan || 'free', av: /^https?:/.test(u.av || '') ? u.av : '' },
          pv: { desc: pv.desc || '', budget: pv.budget || '', date: pv.date || '', name: pv.name || '', phone: pv.phone || '', addr: pv.addr || '' },
        };
      });
      const counts = {
        all: allItems.length,
        open: allItems.filter((x) => x.status === 'open').length,
        filled: allItems.filter((x) => x.status === 'filled').length,
        closed: allItems.filter((x) => x.status === 'closed').length,
        flagged: allItems.filter((x) => !!x.adminFlag || !!x.adminNote).length,
      };
      let list = allItems.filter((x) => fil === 'all' ? true : fil === 'flagged' ? (!!x.adminFlag || !!x.adminNote) : x.status === fil);
      if (q) {
        list = list.filter((x) => norm(x.title).includes(q) || norm(x.province).includes(q) || norm(x.cname).includes(q)
          || norm(x.id).includes(q) || norm(x.user.name).includes(q) || norm(x.user.email).includes(q) || norm(x.user.username).includes(q)
          || norm(x.pv.phone).includes(q) || norm(x.pv.addr).includes(q) || norm(x.pv.desc).includes(q) || norm(x.adminNote).includes(q));
      }
      return res.status(200).json({ items: list.slice(0, 100), counts });
    }

    if (action === 'users') { // danh sách người dùng để tra cứu, cấp gói và xóa tài khoản
      const rawQ = String(req.body.q || '').trim(), q = norm(rawQ);
      const snap = await db.collection('users').limit(500).get();
      const authMap = new Map();
      try {
        const ar = await admin.auth().listUsers(500);
        ar.users.forEach((au) => authMap.set(au.uid, au));
      } catch (e) {}
      const mapUser = (d) => {
        const u = d.data() || {}, au = authMap.get(d.id);
        const email = u.email || (au && au.email) || '';
        return { uid: d.id, name: u.name || (au && au.displayName) || '', email, username: u.username || '', phone: u.phone || '',
          plan: u.plan || 'free', planUntil: msOf(u.planUntil), kyc: !!u.kyc, av: /^https?:/.test(u.av || '') ? u.av : '', at: msOf(u.at), isAdmin: isProtectedEmail(email) };
      };
      let list = snap.docs.map(mapUser);
      const seen = new Set(list.map((x) => x.uid));
      for (const [uid, au] of authMap.entries()) {
        if (seen.has(uid)) continue;
        const ct = Date.parse(au.metadata?.creationTime || '') || 0;
        list.push({ uid, name: au.displayName || '', email: au.email || '', username: '', phone: '',
          plan: 'free', planUntil: 0, kyc: false, av: '', at: ct, isAdmin: isProtectedEmail(au.email) });
      }
      if (rawQ && ID.test(rawQ) && !list.some((x) => x.uid === rawQ)) {
        const extra = await db.doc(`users/${rawQ}`).get();
        if (extra.exists) list.unshift(mapUser(extra));
      }
      if (q) {
        list = list.filter((u) => norm(u.name).includes(q) || norm(u.email).includes(q) || norm(u.username).includes(q) || norm(u.uid).includes(q) || norm(u.phone).includes(q));
      }
      list.sort((x, y) => y.at - x.at);
      return res.status(200).json({ items: list.slice(0, 80), total: list.length });
    }

    if (action === 'broadcast') { // gửi thông báo hệ thống tới người dùng
      const title = String(req.body.title || '').trim().slice(0, 100);
      const message = String(req.body.message || '').trim().slice(0, 300);
      const target = ['all', 'free', 'paid'].includes(req.body.target) ? req.body.target : 'all';
      if (!title || !message) return res.status(400).json({ error: 'missing' });
      const snap = await db.collection('users').limit(500).get();
      const uids = snap.docs.filter((d) => {
        const p = d.data().plan || 'free';
        return target === 'all' || (target === 'free' ? p === 'free' : p !== 'free');
      }).map((d) => d.id);
      const ts = admin.firestore.FieldValue.serverTimestamp();
      for (let i = 0; i < uids.length; i += 400) {
        const b = db.batch();
        uids.slice(i, i + 400).forEach((uid) => b.set(db.collection(`users/${uid}/notifs`).doc(), { type: 'system', title, text: message, read: false, at: ts }));
        await b.commit();
      }
      await sendPush(db, admin, { uids, type: 'system', title, body: message, url: '/', tag: 'sys_' + Date.now() });
      return res.status(200).json({ ok: true, sent: uids.length });
    }

    if (!ID.test(String(id || ''))) return res.status(400).json({ error: 'id' });

    if (action === 'deleteUser') { // xóa đồng bộ Firebase Auth + Firestore + media R2 của người dùng
      if (id === a.uid) return res.status(400).json({ error: 'protected' });
      const uref = db.doc(`users/${id}`), us = await uref.get();
      let authUser = null;
      try { authUser = await admin.auth().getUser(id); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
      if (!us.exists && !authUser) return res.status(404).json({ error: 'notfound' });
      const u = us.exists ? (us.data() || {}) : {};
      if (isProtectedEmail(u.email) || isProtectedEmail(authUser && authUser.email)) {
        return res.status(403).json({ error: 'protected' });
      }
      if (u.username) await db.doc(`usernames/${String(u.username).toLowerCase()}`).delete().catch(() => {});
      await delQuery(db, db.collection('usernames').where('uid', '==', id));
      await delSub(db, uref.collection('notifs'));
      await delSub(db, uref.collection('pushTokens'));
      if (us.exists) await uref.delete();
      await db.doc(`partnerRequests/${id}`).delete().catch(() => {});
      const posts = await delQuery(db, db.collection('posts').where('uid', '==', id), (d) => delSub(db, d.ref.collection('comments')));
      const dailies = await delQuery(db, db.collection('dailies').where('uid', '==', id));
      const follows = (await delQuery(db, db.collection('follows').where('from', '==', id)))
        + (await delQuery(db, db.collection('follows').where('to', '==', id)));
      const orders = await delQuery(db, db.collection('orders').where('uid', '==', id), async (d) => {
        await delSub(db, d.ref.collection('private'));
        await delSub(db, d.ref.collection('applies'));
        await delSub(db, d.ref.collection('unlocks'));
      });
      const chats = await delQuery(db, db.collection('chats').where('members', 'array-contains', id), (d) => delSub(db, d.ref.collection('messages')));
      const reviews = (await delQuery(db, db.collection('reviews').where('from', '==', id)))
        + (await delQuery(db, db.collection('reviews').where('to', '==', id)));
      const r2 = await delR2User(id);
      if (authUser) {
        try { await admin.auth().deleteUser(id); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
      }
      return res.status(200).json({ ok: true, uid: id, deleted: { posts, dailies, orders, follows, chats, reviews, r2 } });
    }

    if (action === 'setPlan') { // cấp / đổi gói Standard, Premium hoặc Free cho bất kỳ người dùng nào
      const targetPlan = String(req.body.plan || '').toLowerCase();
      if (!['free', 'standard', 'premium'].includes(targetPlan)) return res.status(400).json({ error: 'plan' });
      let days = Number(req.body.days);
      if (targetPlan === 'free') days = 0;
      else if (days !== 0) days = Math.min(3650, Math.max(1, Math.round(Number.isFinite(days) ? days : 30)));
      const uref = db.doc(`users/${id}`), us = await uref.get();
      if (!us.exists) return res.status(404).json({ error: 'notfound' });
      const ts = admin.firestore.FieldValue.serverTimestamp(), del = admin.firestore.FieldValue.delete();
      const untilMs = (targetPlan !== 'free' && days > 0) ? Date.now() + days * DAY : 0;
      const upd = targetPlan === 'free'
        ? { plan: 'free', planUntil: del, lastRenewNotifDay: del }
        : { plan: targetPlan, planUntil: untilMs ? admin.firestore.Timestamp.fromMillis(untilMs) : del, planGrantedBy: a.email, planGrantedAt: ts, lastRenewNotifDay: del };
      await uref.update(upd);
      const media = await syncPlanMedia(db, admin, id, targetPlan).catch(() => ({ hidden: 0, restored: 0, totalHidden: 0, totalVisible: 0 }));
      const notifData = { type: 'plan', plan: targetPlan, days: targetPlan === 'free' ? 0 : days, byAdmin: true, read: false, at: ts };
      if (targetPlan === 'free' && media.totalHidden > 0) notifData.hiddenCount = media.totalHidden;
      if (media.restored > 0) notifData.restoredCount = media.restored;
      await db.collection(`users/${id}/notifs`).add(notifData);
      const label = targetPlan === 'premium' ? 'Premium' : targetPlan === 'standard' ? 'Standard' : 'Free';
      const pushBody = targetPlan === 'free'
        ? (media.totalHidden > 0 ? `Tài khoản của bạn đã được chuyển về gói Free (${media.totalHidden} bài viết/media ngoài phạm vi Free đã được tạm ẩn).` : 'Tài khoản của bạn đã được chuyển về gói Free.')
        : `Quản trị viên đã kích hoạt gói ${label} cho bạn${days > 0 ? ` (${days} ngày)` : ' (không thời hạn)'}.${media.restored > 0 ? ` Đã tự động mở lại ${media.restored} bài viết/media.` : ''}`;
      sendPush(db, admin, { uids: [id], type: 'plan', title: 'FOHU – Cập nhật gói thành viên', body: pushBody, url: '/partner', tag: 'plan_' + id }).catch(() => {});
      return res.status(200).json({ ok: true, plan: targetPlan, planUntil: untilMs, media });
    }

    if (action === 'ticketDone') {
      const ref = db.doc(`supportTickets/${id}`);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'notfound' });
      await ref.update({ status: 'done', doneBy: a.email });
      return res.status(200).json({ ok: true });
    }

    if (action === 'orderStatus') { // quản trị đổi trạng thái đơn hàng: open | filled | closed
      const st = String(req.body.status || '').toLowerCase();
      if (!['open', 'filled', 'closed'].includes(st)) return res.status(400).json({ error: 'status' });
      const ref = db.doc(`orders/${id}`), snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'notfound' });
      const ts = admin.firestore.FieldValue.serverTimestamp(), del = admin.firestore.FieldValue.delete();
      const upd = { status: st, adminUpdatedBy: a.email, adminUpdatedAt: ts };
      if (st === 'closed') upd.closedAt = snap.data().closedAt || ts;
      else upd.closedAt = del;
      await ref.update(upd);
      return res.status(200).json({ ok: true, id, status: st });
    }

    if (action === 'orderMark') { // quản trị đánh dấu nhãn (nổi bật / xác thực / cảnh báo) & ghi chú nội bộ cho đơn hàng
      const flag = String(req.body.flag || '').toLowerCase();
      if (!['', 'featured', 'verified', 'warn'].includes(flag)) return res.status(400).json({ error: 'flag' });
      const note = String(req.body.note || '').trim().slice(0, 300);
      const ref = db.doc(`orders/${id}`), snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'notfound' });
      const ts = admin.firestore.FieldValue.serverTimestamp(), del = admin.firestore.FieldValue.delete();
      await ref.update({
        adminFlag: flag || del,
        adminNote: note || del,
        adminMarkedBy: (flag || note) ? a.email : del,
        adminMarkedAt: (flag || note) ? ts : del,
      });
      return res.status(200).json({ ok: true, id, adminFlag: flag, adminNote: note });
    }

    if (action === 'deleteOrder') { // quản trị xóa vĩnh viễn đơn hàng cùng subcollections & ảnh minh họa R2
      const ref = db.doc(`orders/${id}`), snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'notfound' });
      const data = snap.data() || {};
      const pubBase = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
      let r2Deleted = 0;
      if (process.env.R2_BUCKET && pubBase && Array.isArray(data.imgs) && data.imgs.length) {
        const objs = data.imgs
          .filter((u) => typeof u === 'string' && u.startsWith(pubBase + '/'))
          .map((u) => u.slice(pubBase.length + 1))
          .filter((k) => k && !k.includes('..') && k.startsWith('orders/'))
          .map((Key) => ({ Key }));
        if (objs.length) {
          try {
            await s3.send(new DeleteObjectsCommand({ Bucket: process.env.R2_BUCKET, Delete: { Objects: objs } }));
            r2Deleted = objs.length;
          } catch (e) { /* bỏ qua lỗi dọn R2 */ }
        }
      }
      await delSub(db, ref.collection('private'));
      await delSub(db, ref.collection('applies'));
      await delSub(db, ref.collection('unlocks'));
      await ref.delete();
      return res.status(200).json({ ok: true, id, r2Deleted });
    }

    if (action === 'get') {
      const d = await db.doc(`partnerRequests/${id}`).get();
      if (!d.exists) return res.status(404).json({ error: 'notfound' });
      const x = d.data(), u = (await db.doc(`users/${id}`).get()).data() || {};
      return res.status(200).json({ id, ...brief(x, u), front: x.front || '', back: x.back || '' });
    }

    if (action === 'review') {
      if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision' });
      const why = String(reason || '').trim().slice(0, 200);
      if (decision === 'reject' && !why) return res.status(400).json({ error: 'reason' });
      const ref = db.doc(`partnerRequests/${id}`), snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'notfound' });
      if (snap.data().status !== 'pending') return res.status(409).json({ error: 'conflict' });
      const ts = admin.firestore.FieldValue.serverTimestamp(), del = admin.firestore.FieldValue.delete();
      const b = db.batch();
      // Xóa ảnh CCCD ngay sau khi xử lý (giảm rủi ro lộ dữ liệu nhạy cảm)
      b.update(ref, { status: decision === 'approve' ? 'approved' : 'rejected', reason: decision === 'reject' ? why : '', reviewedBy: a.email, reviewedAt: ts, front: del, back: del });
      if (decision === 'approve') b.update(db.doc(`users/${id}`), { kyc: true });
      b.set(db.collection(`users/${id}/notifs`).doc(), { type: 'kyc', ok: decision === 'approve', text: decision === 'reject' ? why.slice(0, 100) : '', read: false, at: ts });
      await b.commit();
      sendPush(db, admin, {
        uids: [id],
        type: 'kyc',
        title: decision === 'approve' ? 'Hồ sơ đối tác đã được duyệt' : 'Hồ sơ xác minh chưa đạt',
        body: decision === 'approve' ? 'Bạn đã được cấp huy hiệu Đã xác minh trên FOHU.' : why.slice(0, 100),
        url: '/partner',
        tag: 'kyc_' + id,
      }).catch(() => {});
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'action' });
  } catch (e) {
    console.error('admin', e);
    return res.status(500).json({ error: 'server' });
  }
};
