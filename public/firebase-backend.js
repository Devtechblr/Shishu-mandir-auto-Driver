// =====================================================================
//  Firebase backend for the Shishu Mandir driver web app
//  Same data as the Android app (ShishuMandirApp/src/backend.js):
//
//  Firestore:
//    approvedDrivers/{phone}            { autoNumber, name? }  – trust's list (Firebase console)
//    registeredPhones/{phone}           { uid }
//    drivers/{uid}                      { name, phone, autoNumber, createdAt, notifSeenAt?, reminderSeen? }
//    drivers/{uid}/entries/{date}       { date, km, earnings, photoPath, createdAt }
//    drivers/{uid}/notifications/{id}   { type, title, body, createdAt }
//    announcements/{id}                 { date: "YYYY-MM-DD", title, message, sentBy?, createdAt? } – trust messages (admin panel → Driver Notifications)
//  Storage:
//    meterPhotos/{uid}/{date}.jpg
// =====================================================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js";
import { getStorage, ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-storage.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);

const loginEmail = (phone) => `${phone}@drivers.shishumandir.app`;
const userError = (msg) => Object.assign(new Error(msg), { friendly: true });

// ---------- friendly error messages ----------
function friendly(e, fallback = "Something went wrong. Please try again.") {
  if (e?.friendly) return e;
  const map = {
    "auth/too-many-requests": "Too many tries. Please wait a few minutes and try again.",
    "auth/network-request-failed": "No internet connection. Please check and try again.",
    "auth/wrong-password": "Wrong phone number or password",
    "auth/user-not-found": "Wrong phone number or password",
    "auth/invalid-credential": "Wrong phone number or password",
    "auth/invalid-email": "Wrong phone number or password",
    "auth/weak-password": "Password must be at least 6 characters",
    "auth/requires-recent-login": "Please logout and login again, then try.",
    "auth/email-already-in-use": "This number already has an account. Please login.",
    "auth/operation-not-allowed": "Sign-up is not switched on yet. Please contact the Shishu Mandir office.",
    unavailable: "No internet connection. Please check and try again.",
    "permission-denied": "Not allowed. Please contact the Shishu Mandir office.",
    "storage/unauthorized": "Photo upload not allowed. Please contact the office.",
    "storage/retry-limit-exceeded": "Photo upload failed. Check your internet and try again.",
    "storage/unknown": "Photo saving is not set up yet. Please contact the Shishu Mandir office.",
    "storage/bucket-not-found": "Photo saving is not set up yet. Please contact the Shishu Mandir office.",
    "storage/project-not-found": "Photo saving is not set up yet. Please contact the Shishu Mandir office.",
  };
  if (!map[e?.code]) console.error(e);
  return userError(map[e?.code] || fallback);
}

const toIso = (ts) => (ts?.toDate ? ts.toDate().toISOString() : null);

// ---------- session ----------
let registering = false;

// Calls back once with the signed-in driver's profile, or null
export function firstSession() {
  return new Promise((resolve) => {
    const stop = onAuthStateChanged(auth, async (user) => {
      if (registering) return;
      stop();
      if (!user) return resolve(null);
      try {
        resolve(await loadProfile());
      } catch {
        await signOut(auth).catch(() => {});
        resolve(null);
      }
    });
  });
}

// settings/dateLock, set by the Super Admin: { unlocked, fromDate, until, drivers: [uid] (empty = all) }.
// Returns { fromDate, until (ms) } when this driver may add past days now, else null.
async function loadDateLock(uid) {
  try {
    const snap = await getDoc(doc(db, "settings", "dateLock"));
    const l = snap.exists() ? snap.data() : null;
    const until = l?.until?.toMillis ? l.until.toMillis() : 0;
    if (!l || l.unlocked !== true || until <= Date.now() || typeof l.fromDate !== "string") return null;
    if (Array.isArray(l.drivers) && l.drivers.length && !l.drivers.includes(uid)) return null;
    return { fromDate: l.fromDate, until };
  } catch {
    return null; // can't read it: today only
  }
}

export async function loadProfile() {
  const user = auth.currentUser;
  if (!user) throw userError("Please login again");
  try {
    const snap = await getDoc(doc(db, "drivers", user.uid));
    if (!snap.exists()) throw userError("Profile not found");
    const d = snap.data();
    const [all, dateLock] = await Promise.all([listEntries(null), loadDateLock(user.uid)]);
    return {
      id: user.uid,
      name: d.name,
      phone: d.phone,
      autoNumber: d.autoNumber || "",
      createdAt: toIso(d.createdAt) || new Date().toISOString(),
      totals: all.totals,
      // every entry (newest first): the app shows months and history from this without asking again
      entries: all.entries,
      notifSeenAt: d.notifSeenAt?.toMillis ? d.notifSeenAt.toMillis() : 0,
      reminderSeen: d.reminderSeen || "",
      // the last km meter reading (null until the first entry with a reading)
      meter: typeof d.meter === "number" ? d.meter : null,
      meterDate: d.meterDate || "",
      // past days the Super Admin unlocked for this driver (null = today only)
      dateLock,
    };
  } catch (e) {
    throw friendly(e);
  }
}

export const logout = () => signOut(auth);

// ---------- registration (phone must be on the trust's list; no OTP for now, like the Android app) ----------
export async function lookupPhone(phone) {
  try {
    if ((await getDoc(doc(db, "registeredPhones", phone))).exists()) throw userError("This number already has an account. Please login.");
    const ap = await getDoc(doc(db, "approvedDrivers", phone));
    if (!ap.exists()) throw userError("This number is not registered with Shishu Mandir. Please contact the office.");
    const a = ap.data();
    return { name: a.name || "", autoNumber: String(a.autoNumber || "").toUpperCase() };
  } catch (e) {
    throw friendly(e);
  }
}

export async function register({ phone, name, password }) {
  registering = true;
  try {
    const ap = await getDoc(doc(db, "approvedDrivers", phone));
    if (!ap.exists()) throw userError("This number is not registered with Shishu Mandir.");
    if ((await getDoc(doc(db, "registeredPhones", phone))).exists()) throw userError("This number already has an account. Please login.");
    const cred = await createUserWithEmailAndPassword(auth, loginEmail(phone), password);
    await setDoc(doc(db, "drivers", cred.user.uid), {
      name: name.trim(),
      phone,
      autoNumber: ap.data().autoNumber,
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, "registeredPhones", phone), { uid: cred.user.uid });
    await notify("account", "Welcome to Shishu Mandir Autos", `Hello ${name.trim()}! Your account for auto ${ap.data().autoNumber} is ready. Add your kilometers and earnings every day.`);
    return await loadProfile();
  } catch (e) {
    throw friendly(e);
  } finally {
    registering = false;
  }
}

// ---------- login / profile ----------
export async function login(phone, password) {
  try {
    await signInWithEmailAndPassword(auth, loginEmail(phone), password);
  } catch (e) {
    throw friendly(e, "Wrong phone number or password");
  }
  return await loadProfile();
}

export async function changePassword(current, next) {
  const user = auth.currentUser;
  try {
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, current));
  } catch (e) {
    if (["auth/wrong-password", "auth/invalid-credential"].includes(e?.code)) throw userError("Current password is wrong");
    throw friendly(e);
  }
  try {
    await updatePassword(user, next);
    await notify("account", "Password changed", "Your password was changed. If you did not do this, contact the Shishu Mandir office at once.");
  } catch (e) {
    throw friendly(e);
  }
}

export async function updateName(name) {
  try {
    await updateDoc(doc(db, "drivers", auth.currentUser.uid), { name: name.trim() });
    await notify("account", "Profile updated", `Your name was changed to ${name.trim()}.`);
    return await loadProfile();
  } catch (e) {
    throw friendly(e);
  }
}

// ---------- daily entries ----------
const entriesCol = () => collection(db, "drivers", auth.currentUser.uid, "entries");

export async function listEntries(month) {
  try {
    const q = month
      ? query(entriesCol(), where("date", ">=", `${month}-01`), where("date", "<=", `${month}-31`), orderBy("date", "desc"))
      : query(entriesCol(), orderBy("date", "desc"));
    const snap = await getDocs(q);
    const entries = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const totals = entries.reduce((t, e) => ({ days: t.days + 1, km: t.km + e.km, earnings: t.earnings + e.earnings }), { days: 0, km: 0, earnings: 0 });
    return { entries, totals };
  } catch (e) {
    throw friendly(e);
  }
}

// meterStart: the last saved reading (or the starting reading, the very first time); meterEnd: today's reading.
// The entry and the driver's last reading are saved together, so the next day must start from this reading.
export async function addEntry({ date, meterStart, meterEnd, earnings, photo }) {
  const uid = auth.currentUser.uid;
  const km = Math.round((meterEnd - meterStart) * 10) / 10;
  try {
    const entryRef = doc(db, "drivers", uid, "entries", date);
    if ((await getDoc(entryRef)).exists()) throw userError("You already submitted an entry for this date");
    const photoPath = `meterPhotos/${uid}/${date}.jpg`;
    await uploadBytes(ref(storage, photoPath), photo, { contentType: "image/jpeg" });
    const batch = writeBatch(db);
    batch.set(entryRef, { date, km, earnings, photoPath, meterStart, meterEnd, createdAt: serverTimestamp() });
    batch.update(doc(db, "drivers", uid), { meter: meterEnd, meterDate: date });
    await batch.commit();
    await notify("entry", "Entry saved", `${date}: ${km} km, ₹${earnings.toLocaleString("en-IN")} earned. Thank you!`).catch(() => {});
  } catch (e) {
    throw friendly(e, "Could not submit. Please check your internet and try again.");
  }
}

const urlCache = {};
export function photoUrl(path) {
  if (!urlCache[path])
    urlCache[path] = getDownloadURL(ref(storage, path)).catch((e) => {
      delete urlCache[path];
      throw e;
    });
  return urlCache[path];
}

// ---------- notifications ----------
async function notify(type, title, body) {
  await addDoc(collection(db, "drivers", auth.currentUser.uid, "notifications"), { type, title, body, createdAt: serverTimestamp() });
}

// Trust messages come from Firestore → announcements (date "YYYY-MM-DD", title, message)
export async function listNotifications(today) {
  const uid = auth.currentUser?.uid;
  if (!uid) return { items: [], unread: 0 };
  try {
    const [profile, mine, trust, todayEntry, direct] = await Promise.all([
      getDoc(doc(db, "drivers", uid)),
      getDocs(query(collection(db, "drivers", uid, "notifications"), orderBy("createdAt", "desc"), limit(50))),
      getDocs(query(collection(db, "announcements"), orderBy("date", "desc"), limit(30))),
      getDoc(doc(db, "drivers", uid, "entries", today)),
      // messages the office sent to this driver only (sorted below; no extra index needed)
      getDocs(query(collection(db, "driverMessages"), where("toUid", "==", uid), limit(100))).catch(() => ({ docs: [] })),
    ]);
    const p = profile.data() || {};
    const seenAt = p.notifSeenAt?.toMillis ? p.notifSeenAt.toMillis() : 0;
    const joined = (toIso(p.createdAt) || "").slice(0, 10);
    const now = Date.now();
    const list = [
      ...mine.docs.map((d) => ({ id: d.id, ...d.data(), at: d.data().createdAt?.toMillis?.() ?? now })),
      ...trust.docs
        .map((d) => ({
          id: "a-" + d.id,
          type: "trust",
          kind: d.data().kind || "general",
          title: d.data().title,
          body: d.data().message || "",
          date: d.data().date,
          sentAt: d.data().createdAt?.toMillis?.() || 0,
        }))
        .filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a.date || "") && a.title && a.date >= joined)
        // shown from 8 AM on its date; one sent from the admin panel later that day counts from when it was sent,
        // so it still arrives as new
        .map(({ sentAt, ...a }) => ({ ...a, at: Math.max(new Date(a.date + "T08:00:00+05:30").getTime(), sentAt) })),
      ...direct.docs.map((d) => ({
        id: "m-" + d.id,
        type: "message",
        kind: d.data().kind || "general",
        title: d.data().title,
        body: d.data().message || "",
        at: d.data().createdAt?.toMillis?.() ?? now,
      })),
    ]
      .filter((n) => n.at <= now)
      .sort((a, b) => b.at - a.at)
      .slice(0, 50);
    const items = list.map((n) => ({
      id: n.id,
      type: n.type,
      kind: n.kind || "",
      title: String(n.title || ""),
      body: String(n.body || ""),
      createdAt: new Date(n.at).toISOString(),
      unread: n.at > seenAt,
    }));
    if (!todayEntry.exists()) {
      items.unshift({
        id: "remind-" + today,
        type: "reminder",
        title: "Add today's entry",
        body: "You have not added today's kilometers and earnings yet. Add them before the day ends.",
        createdAt: null,
        unread: p.reminderSeen !== today,
      });
    }
    return { items, unread: items.filter((n) => n.unread).length };
  } catch (e) {
    throw friendly(e);
  }
}

// ---------- push notifications (arrive even when the app is closed) ----------
const MESSAGING = "https://www.gstatic.com/firebasejs/13.5.0/firebase-messaging.js";

export function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

// Gets this phone's push address from Firebase and stores it under the driver, so the server can reach the phone.
export async function savePushToken() {
  const uid = auth.currentUser?.uid;
  if (!uid || !pushSupported() || Notification.permission !== "granted") return false;
  const { getMessaging, getToken, isSupported } = await import(MESSAGING);
  if (!(await isSupported())) return false;
  const reg = await navigator.serviceWorker.register("sw.js");
  await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(app), { serviceWorkerRegistration: reg });
  if (!token) return false;
  localStorage.setItem("pushToken", token);
  await setDoc(doc(db, "drivers", uid, "devices", token), {
    token,
    agent: navigator.userAgent.slice(0, 300),
    updatedAt: serverTimestamp(),
  });
  return true;
}

// On sign-out the phone stops getting this driver's notifications.
export async function removePushToken() {
  const token = localStorage.getItem("pushToken");
  const uid = auth.currentUser?.uid;
  localStorage.removeItem("pushToken");
  if (!token || !uid) return;
  try {
    await deleteDoc(doc(db, "drivers", uid, "devices", token));
    const { getMessaging, deleteToken } = await import(MESSAGING);
    await deleteToken(getMessaging(app));
  } catch {}
}

export async function markNotificationsSeen(today) {
  await updateDoc(doc(db, "drivers", auth.currentUser.uid), { notifSeenAt: serverTimestamp(), reminderSeen: today });
}
