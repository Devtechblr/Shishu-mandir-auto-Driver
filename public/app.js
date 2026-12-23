// Shishu Mandir Autos - Driver app (data in Firebase, same as the Android app)
import * as fb from "./firebase-backend.js";
import { t, applyLang, setLang } from "./i18n.js";

// A phone may still hold an older copy of the page than this code. Then fetch the page fresh and reload
// once (only once, so it can never loop).
if (!document.querySelector('#entryForm input[name="meter"]')) {
  if (!sessionStorage.getItem("pageRefreshed")) {
    sessionStorage.setItem("pageRefreshed", "1");
    fetch(location.pathname, { cache: "reload" }).finally(() => location.reload());
  }
  throw new Error("Old copy of the page; reloading");
}
sessionStorage.removeItem("pageRefreshed");

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

let me = null;

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const num = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 1 });
const localDate = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
// today in India: daily entries can only be made for this date (the server checks the same)
const indiaDate = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const thisMonth = () => localDate().slice(0, 7);
const prettyDate = (s) => new Date(s + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const prettyMonth = (m) => new Date(m + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });


function setMsg(form, text, ok = false) {
  const m = $(".msg", form);
  m.textContent = text;
  m.classList.toggle("ok", ok);
}

let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
}

function busy(btn, on, label) {
  btn.disabled = on;
  if (on) {
    btn.dataset.label = btn.innerHTML; // keeps the arrow icon of the sign-in buttons
    btn.textContent = label || "Please wait...";
  } else if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
}

// In-app confirmation box (browser pop-ups can be blocked on phones)
function askConfirm(title, text, yesLabel = "Yes", danger = false) {
  return new Promise((resolve) => {
    const d = $("#confirmDialog");
    $("#confirmTitle").textContent = title;
    $("#confirmText").textContent = text;
    const yes = $("#confirmYes");
    yes.textContent = yesLabel;
    yes.classList.toggle("danger", danger);
    const done = (val) => {
      yes.onclick = $("#confirmNo").onclick = d.onclose = null;
      if (d.open) d.close();
      resolve(val);
    };
    yes.onclick = () => done(true);
    $("#confirmNo").onclick = () => done(false);
    d.onclose = () => done(false);
    d.showModal();
  });
}

function showScreen(id) {
  const boot = $("#bootScreen");
  if (boot) boot.hidden = true;
  $$(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
  window.scrollTo(0, 0);
}

// ---------- auth screen ----------
const tabsEl = $(".tabs");
function showTab(name) {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  tabsEl.classList.toggle("register", name === "register");
  $("#loginForm").classList.toggle("active", name === "login");
  $("#registerForm").classList.toggle("active", name === "register");
  $$("#authScreen .msg").forEach((m) => (m.textContent = ""));
}
$$(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
$$("[data-goto]").forEach((a) => a.addEventListener("click", (e) => (e.preventDefault(), showTab(a.dataset.goto))));
$("#forgotLink").addEventListener("click", (e) => {
  e.preventDefault();
  setMsg($("#loginForm"), t("forgotMsg"), true);
});

$$(".toggle-pw").forEach((btn) =>
  btn.addEventListener("click", () => {
    const input = btn.previousElementSibling;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    if (btn.querySelector("svg")) {
      btn.classList.toggle("on", show); // eye icon: crossed out while the password is visible
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    } else btn.textContent = show ? "Hide" : "Show";
  })
);
$$('input[type="tel"]').forEach((inp) => inp.addEventListener("input", () => (inp.value = inp.value.replace(/\D/g, "").slice(0, 10))));

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = $("button[type=submit]", f);
  if (!/^[6-9]\d{9}$/.test(f.phone.value)) return setMsg(f, t("errPhone"));
  if (!f.password.value) return setMsg(f, t("errPassword"));
  busy(btn, true, t("loggingIn"));
  try {
    me = await fb.login(f.phone.value, f.password.value);
    f.reset();
    setMsg(f, "");
    await enterApp();
  } catch (err) {
    setMsg(f, err.message);
  } finally {
    busy(btn, false);
  }
});

// ---------- register: phone -> details from trust records -> OTP ----------
const regForm = $("#registerForm");
const regBtn = $("button[type=submit]", regForm);
let foundPhone = null; // phone number whose details were found

function setLookup(text, kind = "") {
  const el = $("#lookupStatus");
  el.textContent = text;
  el.className = "lookup " + kind;
}

function resetRegister() {
  foundPhone = null;
  $("#regDetails").hidden = true;
  regBtn.disabled = true;
  setLookup(t("lookupFirst"));
}
resetRegister();

regForm.phone.addEventListener("input", async () => {
  const phone = regForm.phone.value;
  setMsg(regForm, "");
  if (phone === foundPhone) return;
  if (foundPhone) resetRegister();
  if (phone.length < 10) return setLookup("Enter your phone number to find your details");
  if (!/^[6-9]\d{9}$/.test(phone)) return setLookup("Enter a valid 10-digit mobile number", "err");
  setLookup("Checking Shishu Mandir records...", "wait");
  try {
    const r = await fb.lookupPhone(phone);
    if (regForm.phone.value !== phone) return; // number changed while checking
    foundPhone = phone;
    regForm.autoNumber.value = r.autoNumber || "—";
    if (r.name && !regForm.name.value) regForm.name.value = r.name;
    $("#regDetails").hidden = false;
    regBtn.disabled = false;
    setLookup("✓ Found in Shishu Mandir records", "ok");
    (regForm.name.value ? regForm.password : regForm.name).focus();
  } catch (err) {
    if (regForm.phone.value === phone) setLookup(err.message, "err");
  }
});

regForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = regForm;
  if (!foundPhone || f.phone.value !== foundPhone) return setMsg(f, "Enter your phone number first");
  if (f.name.value.trim().length < 2) return setMsg(f, "Enter your full name");
  if (f.password.value.length < 6) return setMsg(f, "Password must be at least 6 characters");
  if (f.password.value !== f.confirm.value) return setMsg(f, "Passwords do not match");
  busy(regBtn, true, "Creating account...");
  try {
    me = await fb.register({ phone: foundPhone, name: f.name.value, password: f.password.value });
    f.reset();
    resetRegister();
    await enterApp();
    toast("Welcome to Shishu Mandir Autos ✓");
  } catch (err) {
    setMsg(f, err.message);
  } finally {
    busy(regBtn, false);
  }
});

// ---------- main app ----------
const pageTitles = { home: null, history: "My History", profile: "My Profile" };

function showPage(name) {
  $$(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.page === name));
  $("#topHello").textContent = name === "home" ? t("hello", { name: me.name.split(" ")[0] }) : "Shishu Mandir";
  $("#topTitle").textContent = pageTitles[name] || "Shishu Mandir";
  window.scrollTo(0, 0);
  if (name === "history") loadHistory();
  if (name === "profile") renderProfile();
}
$$("[data-page]").forEach((b) => b.addEventListener("click", (e) => (e.preventDefault(), showPage(b.dataset.page))));
$("#avatarBtn").addEventListener("click", () => showPage("profile"));

async function enterApp() {
  me ||= await fb.loadProfile();
  $("#avatarBtn").textContent = me.name.charAt(0).toUpperCase();
  showScreen("mainScreen");
  resetEntryForm();
  showPage("home");
  await refreshHome();
  startNotifications();
  setupPush();
  // opened by tapping a notification
  if (new URLSearchParams(location.search).get("open") === "notifications") {
    history.replaceState(null, "", location.pathname);
    openNotifications();
  }
}

// ---------- notifications (bell at the top) ----------
const NOTIF_EVERY_MS = 60 * 1000;
const notifIcons = { reminder: "⏰", entry: "✅", account: "👤", trust: "📢", message: "💬" };
// notices and messages from the office carry a type chosen by the admin
const kindIcons = { meeting: "📅", holiday: "🌴", training: "🎓", documents: "📄", urgent: "⚠️" };
let notifTimer = null;
let notifItems = [];
let notifKnown = null; // ids already shown, so only new ones pop up

function timeAgo(iso) {
  if (!iso) return "Today";
  const mins = Math.round((Date.now() - new Date(iso)) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return mins + " min ago";
  if (mins < 24 * 60) return Math.round(mins / 60) + " hr ago";
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

function setBadge(n) {
  const b = $("#bellBadge");
  b.hidden = !n;
  b.textContent = n > 9 ? "9+" : n;
  $("#bellBtn").setAttribute("aria-label", n ? `Notifications, ${n} new` : "Notifications");
}

function renderNotifications() {
  const el = $("#notifList");
  if (notifKnown === null && !notifItems.length) {
    el.innerHTML = skeletonRows(3);
    return;
  }
  if (!notifItems.length) {
    el.innerHTML = `<div class="empty"><img src="images/ev-auto.webp" alt="" loading="lazy" /><p>No notifications yet</p></div>`;
    return;
  }
  el.innerHTML = notifItems
    .map(
      (n) => `
      <div class="notif ${n.unread ? "unread" : ""} ${esc(n.type)} ${n.kind === "urgent" ? "urgent" : ""}">
        <span class="notif-icon">${kindIcons[n.kind] || notifIcons[n.type] || "🔔"}</span>
        <div class="notif-main">
          ${n.type === "message" ? `<p class="notif-tag">Message for you</p>` : ""}
          <p class="notif-title">${esc(n.title)}</p>
          ${n.body ? `<p class="notif-body">${esc(n.body)}</p>` : ""}
          <p class="notif-time">${esc(timeAgo(n.createdAt))}</p>
        </div>
        ${n.unread ? '<span class="notif-dot"></span>' : ""}
      </div>`
    )
    .join("");
}

function popUp(n) {
  const bell = $("#bellBtn");
  bell.classList.remove("ring");
  void bell.offsetWidth; // restart the animation
  bell.classList.add("ring");
  if (n.type === "trust" || n.type === "reminder") toast("🔔 " + n.title); // your own actions already show their own message
  if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
    try {
      new Notification(n.title, { body: n.body || "", icon: "images/logo.png", tag: n.id });
    } catch {}
  }
}

async function loadNotifications() {
  if (!me) return;
  try {
    const r = await fb.listNotifications(localDate());
    const fresh = r.items.filter((n) => n.unread && notifKnown && !notifKnown.has(n.id));
    notifItems = r.items;
    notifKnown = new Set(r.items.map((n) => n.id));
    setBadge(r.unread);
    if ($("#notifDialog").open) renderNotifications();
    if (fresh.length) popUp(fresh[0]);
  } catch {}
}

function startNotifications() {
  notifKnown = null; // the first load after login fills the list without popping up
  clearInterval(notifTimer);
  loadNotifications();
  notifTimer = setInterval(loadNotifications, NOTIF_EVERY_MS);
}

function stopNotifications() {
  clearInterval(notifTimer);
  notifTimer = null;
  notifItems = [];
  setBadge(0);
}

document.addEventListener("visibilitychange", () => !document.hidden && me && loadNotifications());

// ---------- push: notices reach the phone even when the app is closed ----------
function pushAsk() {
  return fb.pushSupported() && Notification.permission === "default";
}

async function setupPush() {
  $("#pushCard").hidden = !pushAsk();
  if (fb.pushSupported() && Notification.permission === "granted") {
    try {
      await fb.savePushToken();
    } catch (e) {
      console.warn("push", e);
    }
  }
}

async function turnOnPush() {
  const p = await Notification.requestPermission();
  $("#pushCard").hidden = true;
  $("#notifAllow").hidden = true;
  if (p !== "granted") return toast("Notifications are off. You can allow them in the phone's settings.");
  try {
    await fb.savePushToken();
    toast("Notifications turned on ✓");
  } catch (e) {
    console.warn("push", e);
    toast("Could not turn on notifications. Please try again.");
  }
}
$("#pushOnBtn").addEventListener("click", turnOnPush);
$("#pushLaterBtn").addEventListener("click", () => ($("#pushCard").hidden = true));

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (!me) return;
    if (e.data?.type === "push") loadNotifications();
    if (e.data?.type === "open-notifications") openNotifications();
  });
}

async function openNotifications() {
  renderNotifications();
  $("#notifAllow").hidden = !pushAsk();
  $("#notifDialog").showModal();
  if (notifItems.some((n) => n.unread)) {
    try {
      await fb.markNotificationsSeen(localDate());
    } catch {}
    setBadge(0);
  }
}
$("#bellBtn").addEventListener("click", openNotifications);
// when the list is closed, the ones just read stop looking new
$("#notifDialog").addEventListener("close", () => {
  notifItems = notifItems.map((n) => ({ ...n, unread: false }));
});

$("#notifAllowBtn").addEventListener("click", turnOnPush);

async function signOut() {
  stopNotifications();
  me = null;
  await fb.removePushToken();
  fb.logout().catch(() => {});
  showScreen("authScreen");
  showTab("login");
}

$("#logoutBtn").addEventListener("click", async () => {
  if (!(await askConfirm("Logout?", "Do you want to logout from Shishu Mandir Autos?", "Logout", true))) return;
  signOut();
});

// ---------- entry card ----------
const entryForm = $("#entryForm");
let photoData = null;
let monthCache = {}; // month -> entries

// Past days the Super Admin has unlocked for this driver right now (null = today only)
function openPast() {
  const l = me?.dateLock;
  return l && l.until > Date.now() && l.fromDate < indiaDate() ? l : null;
}
function dateAllowed(d) {
  const today = indiaDate();
  if (d === today) return true;
  const l = openPast();
  return !!l && d >= l.fromDate && d < today;
}

function showDateHint() {
  const l = openPast();
  const hint = $("#dateHint");
  hint.classList.toggle("open", !!l);
  hint.textContent = l
    ? t("pastOpen", { from: prettyDate(l.fromDate), until: new Date(l.until).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) })
    : t("todayOnly");
}

function resetEntryForm() {
  entryForm.reset();
  const today = indiaDate();
  const l = openPast();
  entryForm.date.value = today;
  entryForm.date.min = l ? l.fromDate : today;
  entryForm.date.max = today;
  // locked: the date is fixed to today; unlocked: the driver picks a day
  entryForm.date.readOnly = !l;
  entryForm.date.tabIndex = l ? 0 : -1;
  entryForm.date.closest(".input-wrap").classList.toggle("locked", !l);
  entryForm.date.closest(".input-wrap").querySelector(".suffix").textContent = l ? "🔓" : "🔒";
  showDateHint();
  clearPhoto();
  setMsg(entryForm, "");
  updateMeterInfo();
}

function clearPhoto() {
  photoData = null;
  const p = $("#photoPreview");
  if (p.src.startsWith("blob:")) URL.revokeObjectURL(p.src);
  p.hidden = true;
  p.removeAttribute("src");
  $("#photoEmpty").hidden = false;
  $("#photoBusy").hidden = true;
  $("#photoSize").hidden = true;
  entryForm.photo.value = "";
}

// Make the km-meter photo smaller before upload while keeping the meter numbers sharp and easy to read:
// colour, up to 1600 px on the long side, good JPEG quality. Usually 150-300 KB (a phone photo is 3-6 MB).
const PHOTO_LONG_SIDE = 1600;
const PHOTO_MIN_SIDE = 1200;          // never smaller than this, so the digits stay clear
const PHOTO_TARGET = 350 * 1024;      // aim at or below this
const PHOTO_QUALITIES = [0.85, 0.78, 0.7];
const canvasBlob = (c, q) => new Promise((res) => c.toBlob(res, "image/jpeg", q));

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not read this photo. Please take it again."));
    img.src = URL.createObjectURL(file);
  });
}

async function compressImage(file) {
  // decode once (createImageBitmap is fast and light on memory; older phones use <img>)
  let src, w, h, done = () => {};
  try {
    src = await createImageBitmap(file);
    done = () => src.close?.();
  } catch {
    src = await loadImage(file);
    done = () => URL.revokeObjectURL(src.src);
  }
  try {
    w = src.width || src.naturalWidth;
    h = src.height || src.naturalHeight;
    if (!w || !h) throw new Error("Could not read this photo. Please take it again.");
    // one colour copy, at most 1600 px on the long side
    const big = Math.max(w, h);
    const draw = (long) => {
      const s = Math.min(1, long / big);
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w * s));
      c.height = Math.max(1, Math.round(h * s));
      const g = c.getContext("2d");
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = "high";
      g.drawImage(src, 0, 0, c.width, c.height);
      return c;
    };

    // good quality first; only very detailed photos get a little lower quality, then a little smaller
    let best = null;
    for (const long of [PHOTO_LONG_SIDE, PHOTO_MIN_SIDE]) {
      const canvas = draw(long);
      for (const q of PHOTO_QUALITIES) {
        const blob = await canvasBlob(canvas, q);
        if (!blob) continue;
        if (!best || blob.size < best.size) best = blob;
        if (blob.size <= PHOTO_TARGET) return blob;
      }
    }
    if (!best) throw new Error("Could not read this photo. Please take it again.");
    return best; // still sharp; a bit bigger than the aim
  } finally {
    done();
  }
}

const kb = (n) => (n / 1024).toFixed(1).replace(/\.0$/, "") + " KB";

entryForm.photo.addEventListener("change", async () => {
  const file = entryForm.photo.files[0];
  if (!file) return;
  if (file.type && !file.type.startsWith("image/")) {
    entryForm.photo.value = "";
    return setMsg(entryForm, t("errPhoto"));
  }
  $("#photoEmpty").hidden = true;
  $("#photoBusy").hidden = false;
  try {
    photoData = await compressImage(file);
    if ($("#photoPreview").src.startsWith("blob:")) URL.revokeObjectURL($("#photoPreview").src);
    $("#photoPreview").src = URL.createObjectURL(photoData);
    $("#photoPreview").hidden = false;
    $("#photoSize").textContent = t("photoReady", { size: kb(photoData.size) });
    $("#photoSize").hidden = false;
    setMsg(entryForm, "");
  } catch (err) {
    clearPhoto();
    setMsg(entryForm, err.message);
  } finally {
    $("#photoBusy").hidden = true;
  }
});

entryForm.date.addEventListener("change", updateEntryState);

// ---------- km reading (the driver's total km) ----------
// The box shows the driver's total km so far (greyed). The driver types the new total, which must be above it;
// the km run today = new total - total so far. Example: 100.1 + 20 + 20 = 140.1 so far; typing 150 saves 9.9 km,
// and tomorrow's number must be above 150. A new driver starts from 0.
const round1 = (n) => Math.round(Number(n) * 10) / 10;
const readKm = (v) => (v === "" || v == null || isNaN(Number(v)) ? null : round1(v));
// the total so far: the reading saved with the last entry, or (before the first such entry) the sum of all km
const kmSoFar = () => (me?.meter != null ? round1(me.meter) : round1(me?.totals?.km || 0));

function updateMeterInfo() {
  if (!me) return;
  const base = kmSoFar();
  entryForm.meter.min = base;
  entryForm.meter.placeholder = num(base);
  const info = $("#meterInfo");
  const now = readKm(entryForm.meter.value);
  info.hidden = false;
  info.classList.remove("bad");
  if (now != null) {
    if (now > base) {
      info.innerHTML = t("meterRun", { km: num(round1(now - base)), from: num(base), to: num(now) });
      return;
    }
    info.classList.add("bad");
    info.innerHTML = t("meterBelow", { n: num(base) });
    return;
  }
  info.innerHTML = t("meterLast", { n: num(base) });
}
entryForm.meter.addEventListener("input", updateMeterInfo);

function updateEntryState() {
  const d = entryForm.date.value;
  const today = indiaDate();
  $("#todayPill").textContent = d === today ? t("today") : d ? prettyDate(d) : "";
  const month = d.slice(0, 7);
  const existing = (monthCache[month] || me?.entries || []).find((e) => e.date === d);
  const btn = $("#entrySubmit");
  if (existing) {
    btn.disabled = true;
    btn.textContent = t(d === today ? "alreadySubmitted" : "dayDone");
  } else {
    btn.disabled = false;
    btn.textContent = t("submitEntry");
  }
  updateMeterInfo();
  // Today's done banner
  const todayEntry = (monthCache[today.slice(0, 7)] || []).find((e) => e.date === today);
  $("#todayDone").hidden = !todayEntry;
  if (todayEntry) $("#todayDoneText").textContent = `${num(todayEntry.km)} km · ${money(todayEntry.earnings)}`;
}

entryForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = entryForm;
  const earnings = f.earnings.value;
  const date = f.date.value;
  if (!dateAllowed(date)) {
    me = await fb.loadProfile().catch(() => me); // the Super Admin may have locked it meanwhile
    resetEntryForm();
    updateEntryState();
    return setMsg(f, t("errNotToday"));
  }
  if ((me?.entries || []).some((e) => e.date === date)) return setMsg(f, t("dayDone"));
  const start = kmSoFar();
  const end = readKm(f.meter.value);
  if (end == null || end < 0) return setMsg(f, t("errMeter"));
  if (end <= start) return setMsg(f, t("errMeterLow", { n: num(start) }));
  if (end - start > 1000) return setMsg(f, t("errMeterHigh"));
  if (earnings === "" || Number(earnings) < 0) return setMsg(f, t("errEarnings"));
  if (!photoData) return setMsg(f, t("errPhoto"));
  const ok = await askConfirm(
    t("confirmTitle"),
    t("confirmBody", { date: prettyDate(date), from: num(start), to: num(end), km: num(round1(end - start)), money: money(earnings) }),
    t("submit")
  );
  if (!ok) return;

  const btn = $("#entrySubmit");
  busy(btn, true, t("submitting"));
  try {
    await fb.addEntry({ date, meterStart: start, meterEnd: end, earnings: Math.round(Number(earnings) * 100) / 100, photo: photoData });
    toast(t("entrySubmitted"));
    monthCache = {};
    resetEntryForm();
    me = await fb.loadProfile();
    await refreshHome();
    loadNotifications();
  } catch (err) {
    busy(btn, false);
    setMsg(f, err.message);
  }
});

// ---------- home dashboard ----------
const homeMonth = $("#homeMonth");
homeMonth.value = thisMonth();
homeMonth.max = thisMonth();
homeMonth.addEventListener("change", () => refreshHome());

async function getMonth(month) {
  if (!monthCache[month])
    monthCache[month] = me?.entries ? me.entries.filter((e) => e.date.startsWith(month)) : (await fb.listEntries(month)).entries;
  return monthCache[month];
}

const sum = (list) => ({
  days: list.length,
  km: list.reduce((s, e) => s + e.km, 0),
  earnings: list.reduce((s, e) => s + e.earnings, 0),
});

// grey placeholders while data loads
const skeletonRows = (n = 3) =>
  Array.from({ length: n }, () => '<div class="row sk-row"><span class="sk sk-thumb"></span><div class="row-main"><span class="sk sk-line"></span><span class="sk sk-line short"></span></div><span class="sk sk-amt"></span></div>').join("");

async function refreshHome() {
  const month = homeMonth.value || thisMonth();
  if (!monthCache[month]) {
    $$("#mEarn, #mKm, #mDays").forEach((el) => el.classList.add("sk-text"));
    $("#recentList").innerHTML = skeletonRows(3);
  }
  try {
    const [list] = await Promise.all([getMonth(month), getMonth(thisMonth()), getMonth(entryForm.date.value.slice(0, 7) || thisMonth())]);
    const t = sum(list);
    $("#mEarn").textContent = money(t.earnings);
    $("#mKm").textContent = num(t.km);
    $("#mDays").textContent = t.days;
    $$("#mEarn, #mKm, #mDays").forEach((el) => el.classList.toggle("sk-text", false));
    $("#allEarn").textContent = money(me.totals.earnings);
    $("#allKm").textContent = num(me.totals.km);
    $("#allDays").textContent = me.totals.days;
    renderList($("#recentList"), list.slice(0, 5), `No entries in ${prettyMonth(month)} yet`);
    updateEntryState();
  } catch (err) {
    toast(err.message);
  }
}

function renderList(el, list, emptyText) {
  if (!list.length) {
    el.innerHTML = `<div class="empty"><img src="images/ev-auto.webp" alt="" loading="lazy" /><p>${esc(emptyText)}</p></div>`;
    return;
  }
  el.innerHTML = list
    .map(
      (e) => `
      <button class="row" data-photo="${esc(e.photoPath)}" data-caption="${esc(prettyDate(e.date))} · ${esc(num(e.km))} km · ${esc(money(e.earnings))}">
        <img class="thumb" data-path="${esc(e.photoPath)}" alt="" loading="lazy" />
        <div class="row-main">
          <p class="row-date">${esc(prettyDate(e.date))}</p>
          <p class="row-sub">${esc(num(e.km))} km</p>
        </div>
        <p class="row-amt">${esc(money(e.earnings))}</p>
      </button>`
    )
    .join("");
  $$("img[data-path]", el).forEach((img) =>
    fb.photoUrl(img.dataset.path).then((url) => (img.src = url)).catch(() => {})
  );
}

// tap a row -> view meter photo
document.addEventListener("click", (e) => {
  const row = e.target.closest(".row[data-photo]");
  if (!row) return;
  $("#photoBig").removeAttribute("src");
  $("#photoCaption").textContent = row.dataset.caption;
  $("#photoDialog").showModal();
  fb.photoUrl(row.dataset.photo)
    .then((url) => ($("#photoBig").src = url))
    .catch(() => ($("#photoCaption").textContent = "Could not load the photo. Check your internet."));
});

// ---------- history ----------
const historyMonth = $("#historyMonth");
historyMonth.value = thisMonth();
historyMonth.max = thisMonth();
historyMonth.addEventListener("change", () => {
  $("#historyAll").classList.remove("active");
  loadHistory();
});
$("#historyAll").addEventListener("click", () => {
  $("#historyAll").classList.add("active");
  historyMonth.value = "";
  loadHistory();
});

async function loadHistory() {
  const month = historyMonth.value;
  if (!me?.entries) {
    $("#historySummary").innerHTML = '<span class="sk sk-line"></span><span class="sk sk-line short"></span>';
    $("#historyList").innerHTML = skeletonRows(4);
  }
  try {
    const r = me?.entries
      ? (() => {
          const entries = month ? me.entries.filter((e) => e.date.startsWith(month)) : me.entries;
          return { entries, totals: sum(entries) };
        })()
      : await fb.listEntries(month || null);
    const label = month ? prettyMonth(month) : "All time";
    $("#historySummary").innerHTML = `
      <p class="sum-title">${esc(label)}</p>
      <div class="sum-grid">
        <div><b>${esc(money(r.totals.earnings))}</b><span>Earned</span></div>
        <div><b>${esc(num(r.totals.km))}</b><span>km</span></div>
        <div><b>${r.totals.days}</b><span>Days</span></div>
      </div>`;
    renderList($("#historyList"), r.entries, month ? `No entries in ${label}` : "No entries yet");
  } catch (err) {
    toast(err.message);
  }
}

// ---------- profile ----------
function renderProfile() {
  $("#pAvatar").textContent = me.name.charAt(0).toUpperCase();
  $("#pName").textContent = me.name;
  $("#pPhone").textContent = "+91 " + me.phone;
  $("#pAuto").textContent = me.autoNumber ? "🛺 " + me.autoNumber : "Auto number not added";
  $("#pEarn").textContent = money(me.totals.earnings);
  $("#pKm").textContent = num(me.totals.km);
  $("#pDays").textContent = me.totals.days;
  $("#pSince").textContent = "Member since " + new Date(me.createdAt).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

// dialogs
$$("[data-open]").forEach((b) =>
  b.addEventListener("click", () => {
    const d = document.getElementById(b.dataset.open);
    const f = $("form", d);
    if (f) {
      f.reset();
      setMsg(f, "");
    }
    if (d.id === "editDialog") {
      f.name.value = me.name;
      f.autoNumber.value = me.autoNumber;
    }
    d.showModal();
  })
);
$$("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));
$$("dialog").forEach((d) => d.addEventListener("click", (e) => e.target === d && d.close()));

$("#editForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.name.value.trim().length < 2) return setMsg(f, "Enter your full name");
  try {
    me = await fb.updateName(f.name.value);
    $("#avatarBtn").textContent = me.name.charAt(0).toUpperCase();
    renderProfile();
    f.closest("dialog").close();
    toast("Profile updated ✓");
    loadNotifications();
  } catch (err) {
    setMsg(f, err.message);
  }
});

$("#passwordForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.next.value.length < 6) return setMsg(f, "New password must be at least 6 characters");
  if (f.next.value !== f.confirm.value) return setMsg(f, "New passwords do not match");
  try {
    await fb.changePassword(f.current.value, f.next.value);
    f.closest("dialog").close();
    toast("Password changed ✓");
    loadNotifications();
  } catch (err) {
    setMsg(f, err.message);
  }
});

// ---------- start ----------
(async () => {
  try {
    me = await fb.firstSession();
    if (me) return await enterApp();
  } catch {
    me = null;
  }
  showScreen("authScreen");
})();

// ---------- language (English, ಕನ್ನಡ, తెలుగు, हिन्दी) ----------
function refreshLanguage() {
  applyLang();
  if (!foundPhone) setLookup(t("lookupFirst"));
  if (me && $("#mainScreen").classList.contains("active")) {
    const active = $(".nav-item.active")?.dataset.page || "home";
    if (active === "home") $("#topHello").textContent = t("hello", { name: me.name.split(" ")[0] });
    updateEntryState();
    showDateHint();
  }
}
$$("select.lang-pick").forEach((sel) =>
  sel.addEventListener("change", () => {
    setLang(sel.value);
    refreshLanguage();
  })
);
// the language picker inside a Profile menu row must not open anything else
$$(".lang-item").forEach((row) => row.addEventListener("click", (e) => e.stopPropagation()));
refreshLanguage();
