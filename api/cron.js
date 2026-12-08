// Chạy mỗi ngày (vercel.json): (1) hạ gói hết hạn & ẩn media ngoài phạm vi Free, nhắc gia hạn mỗi ngày trước khi hết hạn, (2) xóa Daily quá 24 giờ cùng file trên R2.
const { DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { init } = require('./_admin');
const { s3 } = require('./_lib');
const { REMIND_DAYS, DAY_MS, processUserExpiry, sendDailyRenewReminder } = require('./_planMedia');

module.exports = async (req, res) => {
  if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'auth' });
  try {
    const { db, admin } = init();
    const nowMs = Date.now();
    const nowTs = admin.firestore.Timestamp.fromMillis(nowMs);
    const soonTs = admin.firestore.Timestamp.fromMillis(nowMs + REMIND_DAYS * DAY_MS);

    // 1a) Gói hết hạn: hạ về Free và tạm ẩn media ngoài phạm vi Free
    const ex = await db.collection('users').where('planUntil', '<=', nowTs).limit(400).get();
    let expiredPlans = 0;
    let hiddenPosts = 0;
    for (const d of ex.docs) {
      try {
        const r = await processUserExpiry(db, admin, d, nowMs);
        if (r.expired) {
          expiredPlans += 1;
          hiddenPosts += r.hidden || 0;
        }
      } catch (err) {
        console.error('cron expiry', d.id, err);
      }
    }

    // 1b) Gửi 1 thông báo/ngày liên tục trong 7 ngày trước khi hết hạn gói trả phí
    const soon = await db.collection('users').where('planUntil', '>', nowTs).where('planUntil', '<=', soonTs).limit(400).get();
    let remindedUsers = 0;
    for (const d of soon.docs) {
      try {
        const r = await sendDailyRenewReminder(db, admin, d, nowMs);
        if (r.sent) remindedUsers += 1;
      } catch (err) {
        console.error('cron remind', d.id, err);
      }
    }

    // 2) Daily quá 24 giờ
    const cutoff = admin.firestore.Timestamp.fromMillis(nowMs - 24 * 3600 * 1000);
    const old = await db.collection('dailies').where('at', '<', cutoff).limit(400).get();
    const base = (process.env.R2_PUBLIC_URL || '') + '/';
    const keys = [];
    old.docs.forEach((d) => { const x = d.data(); [x.media, x.thumb, x.music && x.music.url].forEach((u) => { if (typeof u === 'string' && u.startsWith(base)) keys.push(u.slice(base.length)); }); });
    if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: process.env.R2_BUCKET, Delete: { Objects: keys.slice(0, 1000).map((Key) => ({ Key })) } }));
    const b2 = db.batch();
    old.docs.forEach((d) => b2.delete(d.ref));
    if (!old.empty) await b2.commit();

    // 3) Bản ghi khách truy cập theo ngày (dùng để đếm khách duy nhất) chỉ cần giữ vài ngày
    const oldV = await db.collection('vis').where('t', '<', admin.firestore.Timestamp.fromMillis(nowMs - 3 * 24 * 3600 * 1000)).limit(400).get();
    if (!oldV.empty) { const b3 = db.batch(); oldV.docs.forEach((d) => b3.delete(d.ref)); await b3.commit(); }

    res.status(200).json({ expiredPlans, hiddenPosts, remindedUsers, deletedDailies: old.size, deletedVisits: oldV.size });
  } catch (e) {
    console.error('cron', e);
    res.status(500).json({ error: 'server' });
  }
};
