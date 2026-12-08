// Quản lý nhắc gia hạn mỗi ngày và tự động ẩn/mở lại media theo phạm vi gói thành viên.
const { sendPush } = require('./_push');

const VN_OFFSET_MS = 7 * 3600 * 1000;
const DAY_MS = 864e5;
const REMIND_DAYS = 7;
const FREE_PHOTO_LIMIT = 5;
const STANDARD_VIDEO_LIMIT = 3;

const vnDay = (ms = Date.now()) => new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
const msOf = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : (typeof v === 'number' ? v : 0));

const isVideoPost = (p) => Boolean(p && (p.hasVideo === true || (typeof p.video === 'string' && p.video.trim().length > 0)));

const photoCountOf = (p) => {
  if (!p || isVideoPost(p)) return 0;
  if (Array.isArray(p.imgs) && p.imgs.length) return p.imgs.length;
  if (typeof p.extra === 'number' && Number.isFinite(p.extra) && p.extra >= 0) return 1 + Math.floor(p.extra);
  return typeof p.img === 'string' && p.img.trim().length > 0 ? 1 : 0;
};

function computePlanMediaChanges(posts, targetPlan) {
  const plan = ['free', 'standard', 'premium'].includes(targetPlan) ? targetPlan : 'free';
  const sorted = [...(posts || [])].sort((a, b) => (msOf(b.atMs ?? b.at) - msOf(a.atMs ?? a.at)) || String(b.id || '').localeCompare(String(a.id || '')));

  let usedFreePhotos = 0;
  let usedStdVideos = 0;
  let totalHidden = 0;
  let totalVisible = 0;
  const toHide = [];
  const toRestore = [];

  for (const p of sorted) {
    let shouldHide = false;
    if (plan === 'premium') {
      shouldHide = false;
    } else if (plan === 'standard') {
      if (isVideoPost(p)) {
        if (usedStdVideos < STANDARD_VIDEO_LIMIT) {
          usedStdVideos += 1;
          shouldHide = false;
        } else {
          shouldHide = true;
        }
      } else {
        shouldHide = false;
      }
    } else {
      if (isVideoPost(p)) {
        shouldHide = true;
      } else {
        const cnt = photoCountOf(p);
        if (cnt === 0) {
          shouldHide = false;
        } else if (usedFreePhotos + cnt <= FREE_PHOTO_LIMIT) {
          usedFreePhotos += cnt;
          shouldHide = false;
        } else {
          shouldHide = true;
        }
      }
    }

    const isHidden = p.hiddenByPlan === true;
    if (shouldHide && !isHidden) toHide.push(p);
    else if (!shouldHide && isHidden) toRestore.push(p);

    if (shouldHide) totalHidden += 1;
    else totalVisible += 1;
  }

  return { toHide, toRestore, totalHidden, totalVisible };
}

async function syncPlanMedia(db, admin, uid, targetPlan) {
  const snap = await db.collection('posts').where('uid', '==', uid).get();
  const posts = snap.docs.map((d) => {
    const x = d.data() || {};
    return {
      id: d.id,
      ref: d.ref,
      hasVideo: x.hasVideo,
      video: x.video,
      imgs: x.imgs,
      img: x.img,
      extra: x.extra,
      hiddenByPlan: x.hiddenByPlan === true,
      atMs: msOf(x.at),
    };
  });

  const { toHide, toRestore, totalHidden, totalVisible } = computePlanMediaChanges(posts, targetPlan);
  const del = admin.firestore.FieldValue.delete();
  const ops = [
    ...toHide.map((p) => ({ ref: p.ref, data: { hiddenByPlan: true } })),
    ...toRestore.map((p) => ({ ref: p.ref, data: { hiddenByPlan: del } })),
  ];

  for (let i = 0; i < ops.length; i += 400) {
    const b = db.batch();
    ops.slice(i, i + 400).forEach((op) => b.update(op.ref, op.data));
    await b.commit();
  }

  return { hidden: toHide.length, restored: toRestore.length, totalHidden, totalVisible };
}

async function processUserExpiry(db, admin, uDoc, nowMs = Date.now()) {
  const u = uDoc.data() || {};
  const uid = uDoc.id;
  const prevPlan = u.plan || 'free';
  const del = admin.firestore.FieldValue.delete();
  const ts = admin.firestore.FieldValue.serverTimestamp();

  if (prevPlan === 'free') {
    if (u.planUntil !== undefined || u.lastRenewNotifDay !== undefined) {
      await uDoc.ref.update({ planUntil: del, lastRenewNotifDay: del });
    }
    return { expired: false };
  }

  await uDoc.ref.update({ plan: 'free', planUntil: del, lastRenewNotifDay: del });
  const media = await syncPlanMedia(db, admin, uid, 'free');
  const today = vnDay(nowMs);
  await db.doc(`users/${uid}/notifs/expired_${today}`).set({
    type: 'plan_expired',
    plan: prevPlan,
    hiddenCount: media.totalHidden,
    day: today,
    read: false,
    at: ts,
  });

  const label = prevPlan === 'premium' ? 'Premium' : 'Standard';
  const body = media.totalHidden > 0
    ? `Gói ${label} đã hết hạn. ${media.totalHidden} bài viết/media ngoài phạm vi Free đã được tạm ẩn và sẽ tự động mở lại khi bạn gia hạn.`
    : `Gói ${label} của bạn đã hết hạn. Gia hạn để tiếp tục sử dụng quyền lợi đối tác.`;

  sendPush(db, admin, {
    uids: [uid],
    type: 'plan_expired',
    title: `FOHU – Gói ${label} đã hết hạn`,
    body,
    url: '/partner',
    tag: 'plan_exp_' + today,
  }).catch(() => {});

  return { expired: true, prevPlan, hidden: media.hidden, totalHidden: media.totalHidden };
}

async function sendDailyRenewReminder(db, admin, uDoc, nowMs = Date.now()) {
  const u = uDoc.data() || {};
  const uid = uDoc.id;
  if (!u.plan || u.plan === 'free' || !u.planUntil) return { sent: false };

  const untilMs = msOf(u.planUntil);
  const msLeft = untilMs - nowMs;
  if (!(msLeft > 0 && msLeft <= REMIND_DAYS * DAY_MS)) return { sent: false };

  const today = vnDay(nowMs);
  if (u.lastRenewNotifDay === today) return { sent: false, reason: 'already-sent-today' };

  const daysLeft = Math.max(1, Math.ceil(msLeft / DAY_MS));
  const label = u.plan === 'premium' ? 'Premium' : 'Standard';
  const ts = admin.firestore.FieldValue.serverTimestamp();

  const b = db.batch();
  b.set(db.doc(`users/${uid}/notifs/renew_${today}`), {
    type: 'plan_remind',
    plan: u.plan,
    daysLeft,
    day: today,
    planUntil: u.planUntil,
    read: false,
    at: ts,
  });
  b.update(uDoc.ref, { lastRenewNotifDay: today });
  await b.commit();

  const dayText = daysLeft <= 1 ? 'sắp hết hạn trong hôm nay' : `còn ${daysLeft} ngày nữa sẽ hết hạn`;
  const body = `Gói ${label} của bạn ${dayText}. Gia hạn ngay để không bị tạm ẩn ảnh/video ngoài phạm vi Free.`;

  sendPush(db, admin, {
    uids: [uid],
    type: 'plan_remind',
    title: `FOHU – Nhắc gia hạn gói ${label}`,
    body,
    url: '/partner',
    tag: 'renew_' + today,
  }).catch(() => {});

  return { sent: true, daysLeft, day: today };
}

module.exports = {
  VN_OFFSET_MS,
  DAY_MS,
  REMIND_DAYS,
  FREE_PHOTO_LIMIT,
  STANDARD_VIDEO_LIMIT,
  vnDay,
  isVideoPost,
  photoCountOf,
  computePlanMediaChanges,
  syncPlanMedia,
  processUserExpiry,
  sendDailyRenewReminder,
};
