// Bộ đếm lượt xem & phân tích traffic kiểu Meta cho bài viết và video trên FOHU.
// - POST { action:'ev', events:[...] } : ghi nhận hiển thị (impression), lượt xem (view/play),
//   xem 3 giây (v3s), xem hết (thru), thời lượng xem (watch), chia sẻ (share), tải xuống (dl).
//   Khử trùng lặp người tiếp cận (reach) và phân loại khu vực, giới tính, nhóm tuổi, người theo dõi, thiết bị, nguồn.
// - POST { action:'summary', range:'7'|'30'|'all', media:'all'|'video'|'photo' } : tổng quan traffic của chủ tài khoản.
// - POST { action:'post', postId:'...', range:'7'|'30'|'all' } : phân tích chi tiết 1 bài viết / video + danh sách người đã xem.
const { init } = require('./_admin');
const { verify } = require('./_lib');

const BOT = /bot|crawl|spider|slurp|facebookexternalhit|preview|monitor|lighthouse|headless|curl|wget|python-requests|httpclient/i;
const ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const VID_RE = /^[A-Za-z0-9]{8,40}$/;
const ADMINS = new Set(['fohumedia@gmail.com', 'thien.nguyen1696@gmail.com']);
const EV_TYPES = new Set(['imp', 'view', 'v3s', 'thru', 'watch', 'share', 'dl']);
const SRCS = new Set(['feed', 'profile', 'search', 'tag', 'share', 'direct']);
const GENDERS = new Set(['male', 'female', 'other']);

const vnDay = (ms = Date.now()) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
const deviceOf = (ua) => (/iPad|Tablet|PlayStation/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) ? 'tablet' : (/Mobi|Android|iPhone|iPod/i.test(ua) ? 'mobile' : 'desktop');
const msOf = (v) => (v && v.toMillis ? v.toMillis() : (typeof v === 'number' ? v : 0));

const CITY_MAP = {
  'ho chi minh': 'TP. Hồ Chí Minh', 'ho chi minh city': 'TP. Hồ Chí Minh', 'saigon': 'TP. Hồ Chí Minh', 'hcmc': 'TP. Hồ Chí Minh', 'thu duc': 'TP. Hồ Chí Minh',
  'hanoi': 'Hà Nội', 'ha noi': 'Hà Nội',
  'da nang': 'Đà Nẵng', 'danang': 'Đà Nẵng',
  'hai phong': 'Hải Phòng', 'haiphong': 'Hải Phòng',
  'can tho': 'Cần Thơ', 'cantho': 'Cần Thơ',
  'hue': 'Huế', 'thua thien hue': 'Huế',
  'nha trang': 'Khánh Hòa', 'khanh hoa': 'Khánh Hòa',
  'bien hoa': 'Đồng Nai', 'dong nai': 'Đồng Nai',
  'thu dau mot': 'TP. Hồ Chí Minh', 'binh duong': 'TP. Hồ Chí Minh', 'vung tau': 'TP. Hồ Chí Minh',
  'da lat': 'Lâm Đồng', 'dalat': 'Lâm Đồng', 'lam dong': 'Lâm Đồng',
  'quy nhon': 'Gia Lai', 'pleiku': 'Gia Lai', 'gia lai': 'Gia Lai',
  'buon ma thuot': 'Đắk Lắk', 'dak lak': 'Đắk Lắk',
  'vinh': 'Nghệ An', 'nghe an': 'Nghệ An',
  'thanh hoa': 'Thanh Hóa',
  'ha long': 'Quảng Ninh', 'quang ninh': 'Quảng Ninh',
  'bac ninh': 'Bắc Ninh', 'hung yen': 'Hưng Yên', 'thai nguyen': 'Thái Nguyên',
  'ninh binh': 'Ninh Bình', 'phu tho': 'Phú Thọ', 'lao cai': 'Lào Cai',
  'quang ngai': 'Quảng Ngãi', 'quang tri': 'Quảng Trị', 'ha tinh': 'Hà Tĩnh',
  'tay ninh': 'Tây Ninh', 'dong thap': 'Đồng Tháp', 'an giang': 'An Giang',
  'ca mau': 'Cà Mau', 'vinh long': 'Vĩnh Long', 'son la': 'Sơn La',
  'dien bien': 'Điện Biên', 'lai chau': 'Lai Châu', 'lang son': 'Lạng Sơn',
  'cao bang': 'Cao Bằng', 'tuyen quang': 'Tuyên Quang',
};

function normGeoFromHeaders(headers) {
  try {
    const country = String(headers['x-vercel-ip-country'] || '').trim().toUpperCase();
    const rawCity = decodeURIComponent(String(headers['x-vercel-ip-city'] || '')).trim();
    const key = rawCity.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/\s+/g, ' ');
    if (key && CITY_MAP[key]) return CITY_MAP[key];
    for (const [k, label] of Object.entries(CITY_MAP)) {
      if (key && (key.includes(k) || k.includes(key))) return label;
    }
    if (country && country !== 'VN') return `Quốc tế (${country})`;
    if (rawCity && country === 'VN') return rawCity.slice(0, 40);
    return country === 'VN' ? 'Việt Nam (Khác)' : 'Chưa xác định';
  } catch (e) {
    return 'Chưa xác định';
  }
}

function ageGroupOf(birthYear) {
  const y = Number(birthYear);
  const nowY = new Date().getUTCFullYear();
  if (!Number.isFinite(y) || y < 1930 || y > nowY - 5) return 'unknown';
  const age = nowY - y;
  if (age < 18) return '<18';
  if (age <= 24) return '18-24';
  if (age <= 34) return '25-34';
  if (age <= 44) return '35-44';
  return '45+';
}

function safeKey(s) {
  return String(s || 'Chưa xác định').replace(/[.~*/[\]]/g, ' ').trim().slice(0, 48) || 'Chưa xác định';
}

function daysArray(n) {
  const out = [];
  const now = Date.now();
  for (let i = n - 1; i >= 0; i--) out.push(vnDay(now - i * 86400e3));
  return out;
}

function mergeMap(dst, src) {
  if (!src || typeof src !== 'object') return;
  for (const [k, v] of Object.entries(src)) {
    const n = Number(v || 0);
    if (n > 0) dst[k] = (dst[k] || 0) + n;
  }
}

async function handleEvents(req, res) {
  const ua = String(req.headers['user-agent'] || '');
  if (BOT.test(ua)) return res.status(204).end();

  const body = req.body || {};
  const rawList = Array.isArray(body.events) ? body.events.slice(0, 20) : (body.pid ? [body] : []);
  if (!rawList.length) return res.status(204).end();

  const vid = String(body.v || rawList[0]?.v || '').trim();
  const auth = await verify(req).catch(() => null);
  const viewerUid = auth?.uid || '';
  if (!viewerUid && !VID_RE.test(vid)) return res.status(204).end();

  const { db, admin } = init();
  const inc = admin.firestore.FieldValue.increment;
  const nowMs = Date.now();
  const nowTs = admin.firestore.Timestamp.fromMillis(nowMs);
  const day = vnDay(nowMs);
  const dev = deviceOf(ua);

  // Gom các sự kiện cùng 1 bài viết trong batch để giảm số lần đọc/ghi Firestore
  const grouped = new Map();
  for (const ev of rawList) {
    const pid = String(ev?.pid || '').trim();
    const type = String(ev?.type || '').trim();
    if (!ID_RE.test(pid) || !EV_TYPES.has(type)) continue;
    const src = SRCS.has(ev?.src) ? ev.src : 'feed';
    const sec = type === 'watch' ? Math.min(600, Math.max(0, Math.round(Number(ev?.sec || 0)))) : 0;
    const g = grouped.get(pid) || { pid, imp: 0, view: 0, v3s: 0, thru: 0, watch: 0, share: 0, dl: 0, src };
    if (type === 'imp') g.imp = 1;
    else if (type === 'view') g.view = 1;
    else if (type === 'v3s') g.v3s = 1;
    else if (type === 'thru') g.thru = 1;
    else if (type === 'watch') g.watch = Math.min(600, g.watch + sec);
    else if (type === 'share') g.share = 1;
    else if (type === 'dl') g.dl = 1;
    if (src !== 'feed') g.src = src;
    grouped.set(pid, g);
  }
  if (!grouped.size) return res.status(204).end();

  // Lấy thông tin nhân khẩu học của người xem (nếu đã đăng nhập) + khu vực dự phòng từ GeoIP
  let viewerProf = null;
  if (viewerUid) {
    const uSnap = await db.doc(`users/${viewerUid}`).get().catch(() => null);
    if (uSnap && uSnap.exists) viewerProf = uSnap.data() || {};
  }
  const province = safeKey((viewerProf && viewerProf.province) || normGeoFromHeaders(req.headers));
  const gender = viewerProf && GENDERS.has(viewerProf.gender) ? viewerProf.gender : 'unknown';
  const ageGroup = viewerProf ? ageGroupOf(viewerProf.birthYear) : 'unknown';
  const viewerKey = viewerUid ? `u_${viewerUid}` : `g_${vid}`;

  // Đọc song song các bài viết hợp lệ
  const pids = [...grouped.keys()].slice(0, 15);
  const postDocs = await db.getAll(...pids.map((id) => db.doc(`posts/${id}`))).catch(() => []);
  const postMap = new Map();
  const ownerUids = new Set();
  postDocs.forEach((d) => {
    if (d && d.exists) {
      const data = d.data() || {};
      if (!data.hiddenByPlan && data.uid) {
        postMap.set(d.id, data);
        if (viewerUid && data.uid !== viewerUid) ownerUids.add(data.uid);
      }
    }
  });
  if (!postMap.size) return res.status(204).end();

  // Kiểm tra người xem có đang quan tâm (follow) tác giả hay không
  const followSet = new Set();
  if (viewerUid && ownerUids.size) {
    const fRefs = [...ownerUids].map((ou) => db.doc(`follows/${viewerUid}_${ou}`));
    const fDocs = await db.getAll(...fRefs).catch(() => []);
    fDocs.forEach((d, idx) => { if (d && d.exists) followSet.add([...ownerUids][idx]); });
  }

  // Đọc bản ghi viewer hiện có của từng bài để khử trùng lặp Reach + chống spam
  const validPids = [...postMap.keys()];
  const vRefs = validPids.map((pid) => db.doc(`postInsights/${pid}/viewers/${viewerKey}`));
  const vDocs = await db.getAll(...vRefs).catch(() => []);

  const batch = db.batch();
  let writes = 0;

  validPids.forEach((pid, idx) => {
    const g = grouped.get(pid);
    const post = postMap.get(pid);
    const isVideo = !!post.hasVideo || !!post.video;
    const vDoc = vDocs[idx];
    const prev = vDoc && vDoc.exists ? (vDoc.data() || {}) : null;
    const isNewReach = !prev;
    const lastViewMs = Number(prev?.lastViewAtMs || 0);
    const lastImpMs = Number(prev?.lastImpAtMs || 0);
    const prevDay = String(prev?.lastDay || '');

    // Meta standard:
    // - Ảnh / bài viết: hiển thị >=1.2s (imp) hoặc bấm mở (view) đều tính lượt xem (có cooldown 30s cho feed)
    // - Video: hiển thị (imp) chỉ tính impression + reach; chỉ khi bấm phát (view) mới tính lượt xem video (plays),
    //   đạt >=3s tính views3s, đạt >=90% hoặc >=15s tính thruPlays, và cộng dồn thời lượng xem watchSec.
    let addImp = 0, addView = 0, addV3s = 0, addThru = 0, addWatch = 0, addShare = 0, addDl = 0;

    if (g.imp && (nowMs - lastImpMs > 30000)) {
      addImp = 1;
      if (!isVideo && (nowMs - lastViewMs > 30000)) addView = 1;
    }
    if (g.view) {
      // Mở trực tiếp ảnh hoặc bấm phát video: cooldown ngắn 10s để tính lượt xem lại hợp lệ
      if (nowMs - lastViewMs > 10000 || addView === 0 && !prev) {
        addView = Math.max(addView, 1);
        if (!addImp && isNewReach) addImp = 1;
      }
    }
    if (g.v3s && isVideo) {
      // Đếm lượt xem 3 giây (tối đa 1 lần mỗi 15s / lần phát)
      if (!prev?.v3s || nowMs - Number(prev?.lastV3sAtMs || 0) > 15000) addV3s = 1;
    }
    if (g.thru && isVideo) {
      if (!prev?.thru || nowMs - Number(prev?.lastThruAtMs || 0) > 15000) addThru = 1;
    }
    if (g.watch > 0 && isVideo) addWatch = g.watch;
    if (g.share) addShare = 1;
    if (g.dl) addDl = 1;

    if (!isNewReach && !addImp && !addView && !addV3s && !addThru && !addWatch && !addShare && !addDl) return;

    const isSelf = !!viewerUid && viewerUid === post.uid;
    const isFollower = !!viewerUid && !isSelf && followSet.has(post.uid);
    const audKey = !viewerUid ? 'guest' : (isFollower ? 'follower' : 'nonFollower');
    const isNewDayReach = prevDay !== day;

    // 1) Cập nhật bộ đếm công khai trên posts/{pid}
    const postUpd = {};
    if (addView) postUpd.views = inc(addView);
    if (isNewReach) postUpd.reach = inc(1);
    if (addV3s) postUpd.views3s = inc(addV3s);
    if (addWatch) postUpd.watchSec = inc(addWatch);
    if (addShare) postUpd.shares = inc(addShare);
    if (addDl) postUpd.downloads = inc(addDl);
    if (Object.keys(postUpd).length) {
      batch.update(db.doc(`posts/${pid}`), postUpd);
      writes++;
    }

    // 2) Cập nhật tài liệu phân tích chi tiết postInsights/{pid}
    const insUpd = {
      ownerUid: post.uid,
      isVideo,
      updatedAt: nowTs,
    };
    if (addImp) insUpd.impressions = inc(addImp);
    if (addView) insUpd.views = inc(addView);
    if (isNewReach) insUpd.reach = inc(1);
    if (addV3s) insUpd.views3s = inc(addV3s);
    if (addThru) insUpd.thruPlays = inc(addThru);
    if (addWatch) insUpd.watchSec = inc(addWatch);
    if (addShare) insUpd.shares = inc(addShare);
    if (addDl) insUpd.downloads = inc(addDl);

    const dayObj = {};
    if (addImp) dayObj.imp = inc(addImp);
    if (addView) dayObj.views = inc(addView);
    if (isNewDayReach) dayObj.reach = inc(1);
    if (addV3s) dayObj.v3s = inc(addV3s);
    if (addWatch) dayObj.watch = inc(addWatch);
    if (Object.keys(dayObj).length) insUpd.byDay = { [day]: dayObj };

    // Nhân khẩu học & khu vực tính theo người tiếp cận duy nhất (Unique Reach như Meta!)
    if (isNewReach) {
      insUpd.geo = { [province]: inc(1) };
      insUpd.gender = { [gender]: inc(1) };
      insUpd.age = { [ageGroup]: inc(1) };
      insUpd.audience = { [audKey]: inc(1) };
      insUpd.dev = { [dev]: inc(1) };
      insUpd.src = { [g.src]: inc(1) };
    }
    batch.set(db.doc(`postInsights/${pid}`), insUpd, { merge: true });
    writes++;

    // 3) Cập nhật hồ sơ người đã xem postInsights/{pid}/viewers/{viewerKey}
    const vUpd = {
      uid: viewerUid || '',
      isGuest: !viewerUid,
      isSelf,
      isFollower,
      province,
      gender,
      ageGroup,
      dev,
      src: prev?.src || g.src,
      lastDay: day,
      lastAt: nowTs,
    };
    if (isNewReach) vUpd.firstAt = nowTs;
    if (addImp) { vUpd.impressions = inc(addImp); vUpd.lastImpAtMs = nowMs; }
    if (addView) { vUpd.views = inc(addView); vUpd.lastViewAtMs = nowMs; }
    if (addV3s) { vUpd.v3s = true; vUpd.v3sCount = inc(addV3s); vUpd.lastV3sAtMs = nowMs; }
    if (addThru) { vUpd.thru = true; vUpd.thruCount = inc(addThru); vUpd.lastThruAtMs = nowMs; }
    if (addWatch) vUpd.watchSec = inc(addWatch);
    if (addShare) vUpd.shares = inc(addShare);
    if (addDl) vUpd.downloads = inc(addDl);
    batch.set(vRefs[idx], vUpd, { merge: true });
    writes++;
  });

  if (writes) await batch.commit();
  return res.status(204).end();
}

async function hydrateUsers(db, uids) {
  const uniq = [...new Set(uids.filter(Boolean))].slice(0, 100);
  const map = {};
  if (!uniq.length) return map;
  const docs = await db.getAll(...uniq.map((id) => db.doc(`users/${id}`))).catch(() => []);
  docs.forEach((d) => {
    if (d && d.exists) {
      const u = d.data() || {};
      map[d.id] = {
        uid: d.id,
        name: u.name || 'Thành viên FOHU',
        username: u.username || '',
        av: u.av || '',
        plan: u.plan || 'free',
        province: u.province || '',
        gender: GENDERS.has(u.gender) ? u.gender : 'unknown',
      };
    }
  });
  return map;
}

async function handleSummary(req, res, auth) {
  const { db } = init();
  const body = req.body || {};
  const range = body.range === '7' ? '7' : body.range === 'all' ? 'all' : '30';
  const media = body.media === 'video' ? 'video' : body.media === 'photo' ? 'photo' : 'all';

  const pSnap = await db.collection('posts').where('uid', '==', auth.uid).limit(150).get();
  const rawPosts = pSnap.docs
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .filter((p) => !p.hiddenByPlan);

  const filteredPosts = rawPosts.filter((p) => {
    const isV = !!p.hasVideo || !!p.video;
    if (media === 'video') return isV;
    if (media === 'photo') return !isV;
    return true;
  });

  if (!filteredPosts.length) {
    const days = daysArray(range === '7' ? 7 : 30);
    return res.status(200).json({
      range, media, generatedAt: Date.now(),
      totals: { posts: 0, videos: 0, photos: 0, views: 0, reach: 0, impressions: 0, views3s: 0, thruPlays: 0, watchSec: 0, avgWatchSec: 0, likes: 0, comments: 0, shares: 0, downloads: 0, engagements: 0, engRate: 0 },
      series: { days, views: days.map(() => 0), reach: days.map(() => 0), imp: days.map(() => 0), watch: days.map(() => 0) },
      geo: {}, gender: {}, age: {}, audience: {}, dev: {}, src: {},
      posts: [], viewers: [], guestViewers: 0,
    });
  }

  // Đọc song song postInsights + số lượng bình luận từng bài
  const insRefs = filteredPosts.map((p) => db.doc(`postInsights/${p.id}`));
  const [insDocs, cmtCounts] = await Promise.all([
    db.getAll(...insRefs).catch(() => []),
    Promise.all(filteredPosts.map((p) => db.collection(`posts/${p.id}/comments`).count().get().then((s) => s.data().count).catch(() => 0))),
  ]);

  const seriesDays = daysArray(range === '7' ? 7 : 30);
  const daySet = new Set(seriesDays);
  const sViews = {}, sReach = {}, sImp = {}, sWatch = {};
  seriesDays.forEach((d) => { sViews[d] = 0; sReach[d] = 0; sImp[d] = 0; sWatch[d] = 0; });

  const geo = {}, gender = {}, age = {}, audience = {}, dev = {}, src = {};
  const tot = { posts: filteredPosts.length, videos: 0, photos: 0, views: 0, reach: 0, impressions: 0, views3s: 0, thruPlays: 0, watchSec: 0, likes: 0, comments: 0, shares: 0, downloads: 0 };

  const postRows = filteredPosts.map((p, i) => {
    const ins = (insDocs[i] && insDocs[i].exists) ? (insDocs[i].data() || {}) : {};
    const isVideo = !!p.hasVideo || !!p.video;
    if (isVideo) tot.videos++; else tot.photos++;

    const byDay = ins.byDay && typeof ins.byDay === 'object' ? ins.byDay : {};
    let rViews = 0, rReach = 0, rImp = 0, rV3s = 0, rWatch = 0;
    for (const [d, obj] of Object.entries(byDay)) {
      if (!obj || typeof obj !== 'object') continue;
      if (daySet.has(d)) {
        const dv = Number(obj.views || 0), dr = Number(obj.reach || 0), di = Number(obj.imp || 0), dw = Number(obj.watch || 0);
        sViews[d] += dv; sReach[d] += dr; sImp[d] += di; sWatch[d] += dw;
        rViews += dv; rReach += dr; rImp += di; rV3s += Number(obj.v3s || 0); rWatch += dw;
      }
    }

    const useAll = range === 'all';
    const views = useAll ? Number(ins.views || p.views || 0) : rViews;
    const reach = useAll ? Number(ins.reach || p.reach || 0) : Math.min(Number(ins.reach || p.reach || rReach), rReach);
    const impressions = useAll ? Number(ins.impressions || 0) : rImp;
    const views3s = useAll ? Number(ins.views3s || p.views3s || 0) : rV3s;
    const thruPlays = Number(ins.thruPlays || 0);
    const watchSec = useAll ? Number(ins.watchSec || p.watchSec || 0) : rWatch;
    const likes = Array.isArray(p.likedBy) ? p.likedBy.length : 0;
    const comments = Number(cmtCounts[i] || 0);
    const shares = Number(ins.shares || p.shares || 0);
    const downloads = Number(ins.downloads || p.downloads || 0);
    const engagements = likes + comments + shares + downloads;
    const base = reach || views;
    const engRate = base ? Math.round((engagements / base) * 1000) / 10 : 0;
    const avgWatchSec = isVideo && views ? Math.round((watchSec / views) * 10) / 10 : 0;

    tot.views += views;
    tot.reach += reach;
    tot.impressions += impressions;
    tot.views3s += views3s;
    tot.thruPlays += thruPlays;
    tot.watchSec += watchSec;
    tot.likes += likes;
    tot.comments += comments;
    tot.shares += shares;
    tot.downloads += downloads;

    // Gộp nhân khẩu học & khu vực
    mergeMap(geo, ins.geo);
    mergeMap(gender, ins.gender);
    mergeMap(age, ins.age);
    mergeMap(audience, ins.audience);
    mergeMap(dev, ins.dev);
    mergeMap(src, ins.src);

    return {
      id: p.id,
      cap: String(p.cap || '').slice(0, 120),
      thumb: p.thumb || p.img || '',
      isVideo,
      atMs: msOf(p.at),
      views, reach, impressions, views3s, thruPlays, watchSec, avgWatchSec,
      likes, comments, shares, downloads, engagements, engRate,
    };
  }).sort((a, b) => (b.views - a.views) || (b.atMs - a.atMs));

  tot.engagements = tot.likes + tot.comments + tot.shares + tot.downloads;
  const engBase = tot.reach || tot.views;
  tot.engRate = engBase ? Math.round((tot.engagements / engBase) * 1000) / 10 : 0;
  tot.avgWatchSec = tot.views ? Math.round((tot.watchSec / tot.views) * 10) / 10 : 0;

  // Lấy danh sách "những ai đã xem" từ tối đa 15 bài có lượt xem gần nhất
  const activePids = postRows.filter((p) => p.views > 0 || p.reach > 0 || p.impressions > 0).slice(0, 15).map((p) => p.id);
  const viewerAgg = new Map();
  let guestViewers = 0;

  if (activePids.length) {
    const vSnaps = await Promise.all(
      activePids.map((pid) => db.collection(`postInsights/${pid}/viewers`).orderBy('lastAt', 'desc').limit(40).get().catch(() => null))
    );
    vSnaps.forEach((snap) => {
      if (!snap) return;
      snap.docs.forEach((d) => {
        const v = d.data() || {};
        if (v.isGuest || !v.uid) { guestViewers++; return; }
        const cur = viewerAgg.get(v.uid) || {
          uid: v.uid, views: 0, impressions: 0, watchSec: 0, postsSeen: 0,
          isFollower: false, isSelf: false, province: v.province || '', gender: v.gender || 'unknown', lastAtMs: 0,
        };
        cur.views += Number(v.views || 0);
        cur.impressions += Number(v.impressions || 0);
        cur.watchSec += Number(v.watchSec || 0);
        cur.postsSeen += 1;
        cur.isFollower = cur.isFollower || !!v.isFollower;
        cur.isSelf = cur.isSelf || !!v.isSelf;
        if (v.province) cur.province = v.province;
        if (GENDERS.has(v.gender)) cur.gender = v.gender;
        const lm = msOf(v.lastAt);
        if (lm > cur.lastAtMs) cur.lastAtMs = lm;
        viewerAgg.set(v.uid, cur);
      });
    });
  }

  const viewerList = [...viewerAgg.values()].sort((a, b) => (b.lastAtMs - a.lastAtMs) || (b.views - a.views)).slice(0, 60);
  const userMap = await hydrateUsers(db, viewerList.map((v) => v.uid));
  const viewers = viewerList.map((v) => {
    const u = userMap[v.uid] || {};
    return {
      ...v,
      name: u.name || 'Thành viên FOHU',
      username: u.username || '',
      av: u.av || '',
      plan: u.plan || 'free',
      province: u.province || v.province || 'Chưa xác định',
      gender: (u.gender && u.gender !== 'unknown') ? u.gender : v.gender,
    };
  });

  return res.status(200).json({
    range, media, generatedAt: Date.now(),
    totals: tot,
    series: {
      days: seriesDays,
      views: seriesDays.map((d) => sViews[d]),
      reach: seriesDays.map((d) => sReach[d]),
      imp: seriesDays.map((d) => sImp[d]),
      watch: seriesDays.map((d) => sWatch[d]),
    },
    geo, gender, age, audience, dev, src,
    posts: postRows,
    viewers,
    guestViewers,
  });
}

async function handlePostDetail(req, res, auth) {
  const { db } = init();
  const body = req.body || {};
  const postId = String(body.postId || '').trim();
  const range = body.range === '7' ? '7' : body.range === 'all' ? 'all' : '30';
  if (!ID_RE.test(postId)) return res.status(400).json({ error: 'postId' });

  const pDoc = await db.doc(`posts/${postId}`).get();
  if (!pDoc.exists) return res.status(404).json({ error: 'notfound' });
  const p = pDoc.data() || {};
  const isAdmin = auth.emailVerified && ADMINS.has(String(auth.email || '').toLowerCase());
  if (p.uid !== auth.uid && !isAdmin) return res.status(403).json({ error: 'forbidden' });

  const [insDoc, cmtSnap, vSnap] = await Promise.all([
    db.doc(`postInsights/${postId}`).get().catch(() => null),
    db.collection(`posts/${postId}/comments`).count().get().catch(() => null),
    db.collection(`postInsights/${postId}/viewers`).orderBy('lastAt', 'desc').limit(120).get().catch(() => null),
  ]);

  const ins = insDoc && insDoc.exists ? (insDoc.data() || {}) : {};
  const isVideo = !!p.hasVideo || !!p.video;
  const seriesDays = daysArray(range === '7' ? 7 : 30);
  const byDay = ins.byDay && typeof ins.byDay === 'object' ? ins.byDay : {};

  const views = Number(ins.views || p.views || 0);
  const reach = Number(ins.reach || p.reach || 0);
  const impressions = Number(ins.impressions || 0);
  const views3s = Number(ins.views3s || p.views3s || 0);
  const thruPlays = Number(ins.thruPlays || 0);
  const watchSec = Number(ins.watchSec || p.watchSec || 0);
  const likes = Array.isArray(p.likedBy) ? p.likedBy.length : 0;
  const comments = cmtSnap ? cmtSnap.data().count : 0;
  const shares = Number(ins.shares || p.shares || 0);
  const downloads = Number(ins.downloads || p.downloads || 0);
  const engagements = likes + comments + shares + downloads;
  const base = reach || views;
  const engRate = base ? Math.round((engagements / base) * 1000) / 10 : 0;
  const avgWatchSec = isVideo && views ? Math.round((watchSec / views) * 10) / 10 : 0;

  let guestViewers = 0;
  const rawViewers = [];
  (vSnap ? vSnap.docs : []).forEach((d) => {
    const v = d.data() || {};
    if (v.isGuest || !v.uid) { guestViewers++; return; }
    rawViewers.push({
      uid: v.uid,
      views: Number(v.views || 0),
      impressions: Number(v.impressions || 0),
      watchSec: Number(v.watchSec || 0),
      v3s: !!v.v3s,
      thru: !!v.thru,
      isFollower: !!v.isFollower,
      isSelf: !!v.isSelf,
      province: v.province || 'Chưa xác định',
      gender: GENDERS.has(v.gender) ? v.gender : 'unknown',
      ageGroup: v.ageGroup || 'unknown',
      dev: v.dev || 'mobile',
      src: v.src || 'feed',
      lastAtMs: msOf(v.lastAt),
    });
  });

  const userMap = await hydrateUsers(db, rawViewers.map((v) => v.uid));
  const viewers = rawViewers.map((v) => {
    const u = userMap[v.uid] || {};
    return {
      ...v,
      name: u.name || 'Thành viên FOHU',
      username: u.username || '',
      av: u.av || '',
      plan: u.plan || 'free',
      province: u.province || v.province || 'Chưa xác định',
      gender: (u.gender && u.gender !== 'unknown') ? u.gender : v.gender,
    };
  });

  return res.status(200).json({
    range, generatedAt: Date.now(),
    post: {
      id: postId,
      cap: String(p.cap || '').slice(0, 200),
      thumb: p.thumb || p.img || '',
      video: p.video || '',
      isVideo,
      atMs: msOf(p.at),
      views, reach, impressions, views3s, thruPlays, watchSec, avgWatchSec,
      likes, comments, shares, downloads, engagements, engRate,
    },
    series: {
      days: seriesDays,
      views: seriesDays.map((d) => Number((byDay[d] && byDay[d].views) || 0)),
      reach: seriesDays.map((d) => Number((byDay[d] && byDay[d].reach) || 0)),
      imp: seriesDays.map((d) => Number((byDay[d] && byDay[d].imp) || 0)),
      watch: seriesDays.map((d) => Number((byDay[d] && byDay[d].watch) || 0)),
    },
    geo: ins.geo || {},
    gender: ins.gender || {},
    age: ins.age || {},
    audience: ins.audience || {},
    dev: ins.dev || {},
    src: ins.src || {},
    viewers,
    guestViewers,
  });
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const action = String((req.body && req.body.action) || 'ev');
    if (action === 'ev') return await handleEvents(req, res);

    const auth = await verify(req);
    if (!auth) return res.status(401).json({ error: 'auth' });
    if (action === 'summary') return await handleSummary(req, res, auth);
    if (action === 'post') return await handlePostDetail(req, res, auth);
    return res.status(400).json({ error: 'action' });
  } catch (e) {
    console.error('insights', e);
    if (req.body && (!req.body.action || req.body.action === 'ev')) return res.status(204).end();
    return res.status(500).json({ error: 'server', detail: e.message || String(e) });
  }
};
