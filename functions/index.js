// Server functions for the Shishu Mandir admin panel (Firebase Blaze plan).
// Deploy: firebase deploy --only functions --project shishu-mandir-app
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

initializeApp();

// The Super Admin sets a new password for an Admin or Registration Admin.
// Only an active Super Admin may call it, and never for another Super Admin.
exports.setAdminPassword = onCall({ region: 'asia-south1' }, async (request) => {
  const caller = request.auth?.uid;
  if (!caller) throw new HttpsError('unauthenticated', 'Please sign in again.');

  const db = getFirestore();
  const me = (await db.doc(`admins/${caller}`).get()).data();
  if (!me || me.status !== 'Active' || me.role !== 'super-admin') {
    throw new HttpsError('permission-denied', 'Only the Super Admin can change an admin password.');
  }

  const { uid, password } = request.data || {};
  if (typeof uid !== 'string' || !uid || uid.includes('/')) {
    throw new HttpsError('invalid-argument', 'Which admin? The account was not given.');
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new HttpsError('invalid-argument', 'Use a password of 8 to 128 characters.');
  }
  if (uid === caller) {
    throw new HttpsError('failed-precondition', 'Change your own password from your Profile.');
  }

  const target = (await db.doc(`admins/${uid}`).get()).data();
  if (!target) throw new HttpsError('not-found', 'This admin account was not found.');
  if (target.role === 'super-admin') {
    throw new HttpsError('permission-denied', 'A Super Admin password cannot be changed here.');
  }

  const auth = getAuth();
  await auth.updateUser(uid, { password });
  // sign the admin out everywhere, so the old password stops working at once
  await auth.revokeRefreshTokens(uid);

  return { ok: true };
});

// The Super Admin deletes an Admin or Registration Admin: their sign-in and their record.
exports.deleteAdmin = onCall({ region: 'asia-south1' }, async (request) => {
  const caller = request.auth?.uid;
  if (!caller) throw new HttpsError('unauthenticated', 'Please sign in again.');

  const db = getFirestore();
  const me = (await db.doc(`admins/${caller}`).get()).data();
  if (!me || me.status !== 'Active' || me.role !== 'super-admin') {
    throw new HttpsError('permission-denied', 'Only the Super Admin can delete an admin account.');
  }

  const { uid } = request.data || {};
  if (typeof uid !== 'string' || !uid || uid.includes('/')) {
    throw new HttpsError('invalid-argument', 'Which admin? The account was not given.');
  }
  if (uid === caller) throw new HttpsError('failed-precondition', 'You cannot delete your own account.');

  const ref = db.doc(`admins/${uid}`);
  const target = (await ref.get()).data();
  if (target && target.role === 'super-admin') {
    throw new HttpsError('permission-denied', 'A Super Admin account cannot be deleted here.');
  }

  await getAuth().deleteUser(uid).catch((e) => {
    if (e.code !== 'auth/user-not-found') throw e;
  });
  await ref.delete();
  return { ok: true };
});

// ---------- push notifications to the driver app ----------
// Each driver's phones are in drivers/{uid}/devices/{token} (saved by the driver app after the driver allows
// notifications). The service worker in the app (public/sw.js) shows them when the app is closed.
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { getMessaging } = require('firebase-admin/messaging');

const REGION = 'asia-south1';
const TZ = 'Asia/Kolkata';
const kindIcon = { meeting: '📅', holiday: '🌴', training: '🎓', documents: '📄', urgent: '⚠️' };

// "YYYY-MM-DD" and the hour in India
function indiaNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

// devices of the given drivers, or of every driver when uids is null → [{ ref, token }]
async function devicesOf(uids) {
  const db = getFirestore();
  if (uids === null) {
    const snap = await db.collectionGroup('devices').get();
    return snap.docs.map((d) => ({ ref: d.ref, token: d.id }));
  }
  const lists = await Promise.all(uids.map((uid) => db.collection('drivers').doc(uid).collection('devices').get()));
  return lists.flatMap((s) => s.docs.map((d) => ({ ref: d.ref, token: d.id })));
}

// Sends one notification to many phones; forgets phones that no longer exist (app removed, signed out, ...)
async function push(devices, { title, body, kind = '', tag = '' }) {
  const seen = new Set();
  devices = devices.filter((d) => !seen.has(d.token) && seen.add(d.token));
  let sent = 0;
  for (let i = 0; i < devices.length; i += 500) {
    const batch = devices.slice(i, i + 500);
    const res = await getMessaging().sendEachForMulticast({
      tokens: batch.map((d) => d.token),
      data: {
        title: ((kindIcon[kind] ? kindIcon[kind] + ' ' : '') + String(title || '')).slice(0, 120),
        body: String(body || '').slice(0, 500),
        kind: String(kind || ''),
        tag: String(tag || ''),
        url: '/?open=notifications',
      },
      webpush: { headers: { Urgency: kind === 'urgent' ? 'high' : 'normal', TTL: String(2 * 24 * 3600) } },
    });
    sent += res.successCount;
    const gone = res.responses
      .map((r, j) => (!r.success && /registration-token-not-registered|invalid-registration-token/.test(r.error?.code || '') ? batch[j] : null))
      .filter(Boolean);
    await Promise.all(gone.map((d) => d.ref.delete().catch(() => {})));
  }
  return sent;
}

// A notice to all drivers. It shows in the app from 8 AM on its date, so it is pushed then:
// at once when sent for today after 8 AM, otherwise by the 8 AM job below.
exports.pushNotice = onDocumentCreated({ document: 'announcements/{id}', region: REGION }, async (event) => {
  const a = event.data?.data();
  if (!a?.title) return;
  const now = indiaNow();
  if (a.date !== now.date || now.hour < 8) return;
  await push(await devicesOf(null), { title: a.title, body: a.message, kind: a.kind, tag: 'notice-' + event.params.id });
  await event.data.ref.update({ pushedAt: new Date() }).catch(() => {});
});

// A message from the office to one driver: pushed at once to that driver's phones.
exports.pushMessage = onDocumentCreated({ document: 'driverMessages/{id}', region: REGION }, async (event) => {
  const m = event.data?.data();
  if (!m?.toUid || !m.title) return;
  await push(await devicesOf([m.toUid]), { title: m.title, body: m.message, kind: m.kind, tag: 'msg-' + event.params.id });
});

// 8 AM: notices dated today that were not pushed yet (sent the day before or early in the morning).
exports.pushMorningNotices = onSchedule({ schedule: '0 8 * * *', timeZone: TZ, region: REGION }, async () => {
  const { date } = indiaNow();
  const snap = await getFirestore().collection('announcements').where('date', '==', date).get();
  const todo = snap.docs.filter((d) => !d.get('pushedAt') && d.get('title'));
  if (!todo.length) return;
  const devices = await devicesOf(null);
  for (const d of todo) {
    await push(devices, { title: d.get('title'), body: d.get('message'), kind: d.get('kind'), tag: 'notice-' + d.id });
    await d.ref.update({ pushedAt: new Date() });
  }
});

// 7 PM: a reminder to drivers who have not added today's entry yet.
exports.pushEntryReminder = onSchedule({ schedule: '0 19 * * *', timeZone: TZ, region: REGION }, async () => {
  const { date } = indiaNow();
  const db = getFirestore();
  const devices = await devicesOf(null);
  const byDriver = new Map();
  for (const d of devices) {
    const uid = d.ref.parent.parent.id;
    if (!byDriver.has(uid)) byDriver.set(uid, []);
    byDriver.get(uid).push(d);
  }
  const missing = [];
  await Promise.all(
    [...byDriver.keys()].map(async (uid) => {
      const e = await db.collection('drivers').doc(uid).collection('entries').doc(date).get();
      if (!e.exists) missing.push(...byDriver.get(uid));
    })
  );
  if (missing.length) {
    await push(missing, {
      title: "⏰ Add today's entry",
      body: "You have not added today's kilometers and earnings yet. Add them before the day ends.",
      tag: 'remind-' + date,
    });
  }
});
