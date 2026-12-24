// Logika slanja push obaveštenja. Ne zavisi od firebase-admin paketa (baza i FCM se prosleđuju),
// pa se može probati na lažnoj bazi (test.mjs).
//
// Šta se šalje (isto kao što aplikacija pokazuje dok je otvorena):
//   1. obaveštenja iz kolekcije `notifications` (zadatak dodeljen, komentar, vraćen u rad)
//   2. podsetnici (`notifyAt`) za zadatke dodeljene radniku
//   3. novi slobodni zadaci: svim radnicima (zakazani tek kad dođe zakazano vreme) (hitan: poseban naslov; hitan dodeljen: „Hitan zadatak“ samo tom radniku)
//   4. admin: radnik je preuzeo ili završio zadatak: svim adminima (osim onoga ko je to uradio)
//   5. admin: radnik je ostavio komentar (pitanje): svim adminima
//   6. ponavljajući zadaci: u izabrane dane i sate pravi se novi zadatak (kolekcija `recurring`)
//   7. mali podsetnik radniku ako zadatak nije završen 3 dana po prispeću (upis u istoriju)
// Da se ništa ne pošalje dvaput, upisuje se oznaka (`pushed`, `pushedNew`, `pushedNotifyAt`).

export const SITE = "https://radni-zadaci.web.app/";
const HOUR = 3600 * 1000;
const GROUP_WINDOW = 8 * HOUR; // novi zadaci u ovom roku, dok prethodni nije otvoren, idu kao jedno obaveštenje sa brojem

// Ocene težine posle završetka zadatka nisu pitanja adminu
const QUICK_REPLIES = ["Easy peasy!", "Osrednje", "Pretežak", "So-so", "Too hard"];

// Status zadatka u poruci adminu: da zna da li treba odgovoriti ili je već rešeno
const STATUS_TEXT = { todo: "čeka", blocked: "čeka", in_progress: "u toku", done: "završen", deleted: "obrisan" };

const DAY = 24 * HOUR;
const FOLLOWUP_HINT = "Ako je potrebna neka pomoć, možeš se obratiti svom lideru.";
const REPEAT_ACTOR = "🔁 Ponavljanje";
let lastSlow = 0; // sporije provere (podsetnik posle 3 dana) rade na svakih ~30 min

// Dan u nedelji (1 = ponedeljak), datum i sat po vremenu u Beogradu
export function belgradeNow(now) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Belgrade", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, dow: { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday], hm: `${p.hour}:${p.minute}` };
}

const NOTIF_TEXT = {
  followup: () => "Mali podsetnik za zadatak",
  assigned: (n) => `${n} vam je dodelio/la zadatak`,
  comment: (n) => `${n} je komentarisao/la`,
  reopened: (n) => `${n} je vratio/la zadatak u rad`,
};

const url = (taskId) => `${SITE}#/zadatak/${encodeURIComponent(taskId)}`;
const millis = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : null);

export async function run({ db, fcm, Timestamp, now = Date.now(), log = console.log, slow }) {
  const since = Timestamp.fromMillis(now - 3 * HOUR);
  const sinceGroup = Timestamp.fromMillis(now - GROUP_WINDOW);
  const poolNotif = new Map(); // uid -> [{ urgent }] nepročitana obaveštenja (i već poslata) u poslednjih 8 h
  const poolVol = []; // [{ urgent }] slobodni zadaci iz poslednjih 8 h koji su još slobodni
  const infoOf = {}; // taskId -> { urgent, status } (keš)
  const taskInfo = async (taskId) => {
    if (!taskId) return { urgent: false, status: null };
    if (!(taskId in infoOf)) {
      try { const t = await db.collection("tasks").doc(taskId).get(); infoOf[taskId] = t.exists ? { urgent: t.data().priority === "high", status: t.data().status || null } : { urgent: false, status: "deleted" }; }
      catch { infoOf[taskId] = { urgent: false, status: null }; }
    }
    return infoOf[taskId];
  };
  const isUrgentTask = async (taskId) => (await taskInfo(taskId)).urgent;
  const outbox = []; // { to: {uids}|{role}, exclude, title, body, tag, taskId, mark: {ref, data} }

  const stamp = Timestamp.fromMillis(now);

  // 0a) Ponavljajući zadaci: u izabrani dan, kad dođe sat, pravi se novi zadatak (isto kao da ga je admin uneo)
  const bn = belgradeNow(now);
  const recs = [];
  (await db.collection("recurring").get()).forEach((r) => recs.push(r));
  for (const r of recs) {
    const d = r.data();
    if (d.active === false || !Array.isArray(d.days) || !d.days.includes(bn.dow)) continue;
    if (d.lastRunDate === bn.date || String(d.time || "08:00") > bn.hm) continue;
    await r.ref.update({ lastRunDate: bn.date }); // prvo oznaka, da se zadatak ne napravi dvaput
    const assigned = d.assignmentType !== "volunteer";
    if (assigned) { // zaduženi radnik mora još da postoji i bude aktivan
      const u = await db.collection("users").doc(d.assignedTo || "-").get();
      if (!u.exists || u.data().active !== true) continue;
    }
    const taskRef = await db.collection("tasks").add({
      title: d.title || "", description: d.description || "", priority: d.priority === "high" ? "high" : "medium",
      assignmentType: assigned ? "assigned" : "volunteer", assignedTo: assigned ? d.assignedTo : "", assignedName: assigned ? d.assignedName || "" : "",
      status: "todo", dueDate: null, notifyAt: null, estMinutes: Number(d.estMinutes) > 0 ? d.estMinutes : 0, createdAt: stamp, updatedAt: stamp,
      createdBy: d.createdBy || "", createdByName: d.createdByName || "", workerComment: "",
      claimedBy: "", claimedByName: "", claimedAt: null, fromRecurring: r.id,
    });
    const act = await db.collection("activity").add({
      taskId: taskRef.id, taskTitle: d.title || "", type: "created", actorId: "system-recurring", actorName: REPEAT_ACTOR,
      at: stamp, from: "", to: d.priority === "high" ? "high" : "medium", details: assigned ? d.assignedName || "" : "volunteer", pushed: true,
    });
    await taskRef.update({ lastActivityId: act.id });
    if (assigned) {
      await db.collection("notifications").add({
        toUid: d.assignedTo, fromUid: d.createdBy || "", fromName: d.createdByName || "Admin", type: "assigned",
        taskId: taskRef.id, taskTitle: d.title || "", at: stamp, read: false,
      });
    }
    log(`Ponavljanje: napravljen zadatak „${d.title}”.`);
  }

  // 0b) Mali podsetnik: zadatak nije završen 3 dana nakon što je stigao radniku (jednom, sa upisom u istoriju)
  const doSlow = slow ?? now - lastSlow >= 25 * 60 * 1000;
  if (doSlow) {
    lastSlow = now;
    const open = [];
    for (const st of ["todo", "in_progress", "blocked"]) (await db.collection("tasks").where("status", "==", st).get()).forEach((x) => open.push(x));
    for (const x of open) {
      const d = x.data();
      if (!d.assignedTo || d.remindedAt) continue;
      const start = Math.max(millis(d.createdAt) || 0, millis(d.notifyAt) || 0, millis(d.claimedAt) || 0); // kad je stigao radniku
      if (!start || now - start < 3 * DAY) continue;
      await x.ref.update({ remindedAt: stamp }); // prvo oznaka, da se ne pošalje dvaput
      await db.collection("notifications").add({
        toUid: d.assignedTo, fromUid: "", fromName: "Radni zadaci", type: "followup", taskId: x.id, taskTitle: d.title || "", at: stamp, read: false,
      });
      await db.collection("activity").add({
        taskId: x.id, taskTitle: d.title || "", type: "reminder", actorId: "system-reminder", actorName: "Podsetnik",
        at: stamp, from: "", to: d.assignedName || "", details: `Mali podsetnik za zadatak. ${FOLLOWUP_HINT}`, pushed: true,
      });
      log(`Podsetnik posle 3 dana: „${d.title}”.`);
    }
  }

  // 1) Obaveštenja za radnike i admine
  const notifs = await db.collection("notifications").where("at", ">=", sinceGroup).get();
  const pending = [];
  notifs.forEach((doc) => {
    const d = doc.data();
    if (d.read !== false || !d.toUid || !NOTIF_TEXT[d.type]) return;
    pending.push({ doc, d });
  });
  for (const { doc, d } of pending) {
    // Zastarelo: zadatak je obrisan ili završen (komentar na završenom zadatku ostaje važan)
    const st = (await taskInfo(d.taskId)).status;
    if (st === "deleted" || (st === "done" && d.type !== "comment")) continue;
    // Hitan zadatak dodeljen radniku dobija posebno obaveštenje
    const urgent = d.type === "assigned" && (await isUrgentTask(d.taskId));
    poolNotif.set(d.toUid, [...(poolNotif.get(d.toUid) || []), { urgent }]);
    if (d.pushed === true) continue;
    outbox.push({
      to: { uids: [d.toUid] },
      title: urgent ? "🔴 Hitan zadatak" : NOTIF_TEXT[d.type](d.fromName || "Admin"),
      body: urgent ? `Dodeljen je vama: ${d.taskTitle || ""}` : d.type === "followup" ? `${d.taskTitle || ""}. ${FOLLOWUP_HINT}` : d.taskTitle || "",
      tag: doc.id, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } }, group: { urgent },
      open: d.type === "comment", // samo komentar vodi do zadatka, ostalo samo otvara aplikaciju
    });
  }

  // 2) Podsetnici (zakazano obaveštenje za dodeljen zadatak)
  const rem = await db.collection("tasks")
    .where("notifyAt", ">=", Timestamp.fromMillis(now - 6 * HOUR))
    .where("notifyAt", "<=", Timestamp.fromMillis(now)).get();
  rem.forEach((doc) => {
    const d = doc.data();
    const m = millis(d.notifyAt);
    if (!d.assignedTo || d.status === "done" || m == null || d.pushedNotifyAt === m) return;
    outbox.push({
      to: { uids: [d.assignedTo] }, title: "Podsetnik za zadatak", body: d.title || "",
      tag: `rz-rem-${d.assignedTo}-${doc.id}-${m}`, taskId: doc.id, mark: { ref: doc.ref, data: { pushedNotifyAt: m } },
      open: false,
    });
  });

  // 3) Novi slobodni zadaci. Zakazan zadatak (obaveštenje u budućnosti) ide radnicima tek kad to vreme dođe.
  const fresh = await db.collection("tasks").where("createdAt", ">=", sinceGroup).get();
  const sched = await db.collection("tasks")
    .where("notifyAt", ">=", sinceGroup).where("notifyAt", "<=", Timestamp.fromMillis(now)).get();
  const seenIds = new Set();
  const addFree = (doc) => {
    if (seenIds.has(doc.id)) return;
    seenIds.add(doc.id);
    const d = doc.data();
    if (d.assignmentType !== "volunteer" || d.assignedTo || d.status === "done") return;
    const at = millis(d.notifyAt);
    if (at != null && at > now) return; // zakazano: još nije vreme
    const urgent = d.priority === "high";
    poolVol.push({ urgent });
    if (d.pushedNew === true) return;
    outbox.push({
      to: { role: "worker" },
      title: urgent ? "🔴 Hitan zadatak (slobodan)" : "Novi slobodan zadatak",
      body: urgent ? `Slobodan je. ${d.title || ""}` : d.title || "",
      tag: `vol-${doc.id}`, taskId: doc.id, mark: { ref: doc.ref, data: { pushedNew: true } }, group: { urgent },
      open: false,
    });
  };
  fresh.forEach(addFree);
  sched.forEach(addFree);

  // 4) Admin: radnik je preuzeo ili završio zadatak
  const acts = await db.collection("activity").where("at", ">=", since).get();
  const actDocs = [];
  acts.forEach((doc) => actDocs.push(doc));
  for (const doc of actDocs) {
    const d = doc.data();
    if (d.pushed === true) continue;
    if (d.type === "comment") { // pitanje radnika adminu (ocene težine se ne računaju)
      if (!d.details || QUICK_REPLIES.includes(d.details)) continue;
      const st = STATUS_TEXT[(await taskInfo(d.taskId)).status];
      outbox.push({
        to: { role: "admin" }, exclude: d.actorId, onlyWorkerActor: d.actorId,
        title: "💬 Komentar radnika", body: `${d.actorName || "Radnik"}: ${String(d.details).slice(0, 120)}${st ? ` (zadatak: ${st})` : ""}`,
        tag: `adm-${doc.id}`, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } },
      });
      continue;
    }
    if (d.type !== "completed" && d.type !== "claimed") continue;
    const done = d.type === "completed";
    outbox.push({
      to: { role: "admin" }, exclude: d.actorId,
      title: done ? "✅ Zadatak završen" : "🙋 Zadatak preuzet",
      body: `${d.actorName || "Radnik"} je ${done ? "završio/la" : "preuzeo/la"} zadatak: ${d.taskTitle || ""}`,
      tag: `adm-${doc.id}`, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } },
    });
  }

  if (!outbox.length) { log("Nema novih obaveštenja."); return { sent: 0, events: 0 }; }

  // Primaoci: aktivni korisnici i tokeni telefona
  const roles = new Map();
  const known = new Set(); // svi postojeći nalozi (i deaktivirani)
  (await db.collection("users").get()).forEach((u) => { known.add(u.id); if (u.data().active === true) roles.set(u.id, u.data().role === "admin" ? "admin" : "worker"); });
  const tokens = new Map(); // uid -> [{ token, ref }]
  (await db.collection("pushTokens").get()).forEach((t) => {
    const uid = t.data().uid;
    if (!known.has(uid)) { t.ref.delete().catch(() => {}); return; } // nalog je obrisan: telefon se više ne vodi
    if (!tokens.has(uid)) tokens.set(uid, []);
    tokens.get(uid).push({ token: t.id, ref: t.ref });
  });

  let sent = 0;
  const deliver = async (targets, data) => {
    if (!targets.length) return;
    const res = await fcm.sendEachForMulticast({
      tokens: targets.map((x) => x.token), data,
      webpush: { headers: { Urgency: "high", TTL: "86400" } },
    });
    res.responses.forEach((r, i) => {
      if (r.success) { sent++; return; }
      const code = (r.error && r.error.code) || "";
      // Telefon se odjavio ili je token istekao: briše se da ne smeta.
      if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) {
        targets[i].ref.delete().catch(() => {});
      } else log(`Slanje nije uspelo (${code})`);
    });
  };
  // Komentar koji je napisao admin nije „pitanje radnika”: samo se označi kao obrađen
  for (let i = outbox.length - 1; i >= 0; i--) {
    const ev = outbox[i];
    if (ev.onlyWorkerActor && roles.get(ev.onlyWorkerActor) !== "worker") { await ev.mark.ref.update(ev.mark.data); outbox.splice(i, 1); }
  }
  const recipients = (ev) => (ev.to.uids || [...roles].filter(([, r]) => r === ev.to.role).map(([id]) => id))
    .filter((id) => roles.has(id) && id !== ev.exclude);

  // Svako obaveštenje stiže pojedinačno, sa nazivom svog zadatka. Samo ako ih je u istom krugu više od 3
  // (npr. admin je odjednom napravio mnogo zadataka), radnik dobija jedno obaveštenje sa brojem.
  const perUser = new Map(); // uid -> nova obaveštenja (grupisana vrsta)
  for (const ev of outbox) if (ev.group) for (const uid of recipients(ev)) perUser.set(uid, [...(perUser.get(uid) || []), ev]);
  const summaries = new Map(); // uid -> { hot, rest }
  for (const [uid, evs] of perUser) {
    if (evs.length > 3) {
      const hot = evs.filter((e) => e.group.urgent).length;
      summaries.set(uid, { hot, rest: evs.length - hot });
    }
  }
  const summarized = new Set(summaries.keys());
  // Broj za ikonicu aplikacije: nepročitana obaveštenja + novi slobodni zadaci iz ovog kruga, najmanje 1
  const newFree = (uid) => (perUser.get(uid) || []).filter((e) => String(e.tag).startsWith("vol-")).length;
  const badgeFor = (uid) => String(Math.max(1, (poolNotif.get(uid) || []).length + newFree(uid)));

  for (const ev of outbox) {
    const uids = recipients(ev).filter((id) => !(ev.group && summarized.has(id)));
    const byBadge = new Map(); // isti broj na ikonici -> jedno slanje svima
    for (const id of uids) { const b = badgeFor(id); byBadge.set(b, [...(byBadge.get(b) || []), ...(tokens.get(id) || [])]); }
    for (const [badge, targets] of byBadge) await deliver(targets, { title: ev.title, body: ev.body, tag: ev.tag, url: ev.open === false ? SITE : url(ev.taskId), badge });
    await ev.mark.ref.update(ev.mark.data); // označi i kad nema tokena, da se ne gomila
  }
  for (const [uid, c] of summaries) {
    const body = [c.hot ? `Hitnih: ${c.hot}` : "", c.rest ? `Običnih: ${c.rest}` : ""].filter(Boolean).join(" · ");
    await deliver(tokens.get(uid) || [], { title: `Novih obaveštenja: ${c.hot + c.rest}`, body, tag: "rz-sum", url: SITE, badge: String(c.hot + c.rest) });
  }
  log(`Obrađeno ${outbox.length} događaja, poslato ${sent} poruka.`);
  return { sent, events: outbox.length };
}
// Logika slanja push obaveštenja. Ne zavisi od firebase-admin paketa (baza i FCM se prosleđuju),
// pa se može probati na lažnoj bazi (test.mjs).
//
// Šta se šalje (isto kao što aplikacija pokazuje dok je otvorena):
//   1. obaveštenja iz kolekcije `notifications` (zadatak dodeljen, komentar, vraćen u rad)
//   2. podsetnici (`notifyAt`) za zadatke dodeljene radniku
//   3. novi slobodni zadaci: svim radnicima (zakazani tek kad dođe zakazano vreme) (hitan: poseban naslov; hitan dodeljen: „Hitan zadatak“ samo tom radniku)
//   4. admin: radnik je preuzeo ili završio zadatak: svim adminima (osim onoga ko je to uradio)
//   5. admin: radnik je ostavio komentar (pitanje): svim adminima
// Da se ništa ne pošalje dvaput, upisuje se oznaka (`pushed`, `pushedNew`, `pushedNotifyAt`).

export const SITE = "https://radni-zadaci.web.app/";
const HOUR = 3600 * 1000;
const GROUP_WINDOW = 8 * HOUR; // novi zadaci u ovom roku, dok prethodni nije otvoren, idu kao jedno obaveštenje sa brojem

// Ocene težine posle završetka zadatka nisu pitanja adminu
const QUICK_REPLIES = ["Easy peasy!", "Osrednje", "Pretežak", "So-so", "Too hard"];

// Status zadatka u poruci adminu: da zna da li treba odgovoriti ili je već rešeno
const STATUS_TEXT = { todo: "čeka", blocked: "čeka", in_progress: "u toku", done: "završen", deleted: "obrisan" };

const NOTIF_TEXT = {
  assigned: (n) => `${n} vam je dodelio/la zadatak`,
  comment: (n) => `${n} je komentarisao/la`,
  reopened: (n) => `${n} je vratio/la zadatak u rad`,
};

const url = (taskId) => `${SITE}#/zadatak/${encodeURIComponent(taskId)}`;
const millis = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : null);

export async function run({ db, fcm, Timestamp, now = Date.now(), log = console.log }) {
  const since = Timestamp.fromMillis(now - 3 * HOUR);
  const sinceGroup = Timestamp.fromMillis(now - GROUP_WINDOW);
  const poolNotif = new Map(); // uid -> [{ urgent }] nepročitana obaveštenja (i već poslata) u poslednjih 8 h
  const poolVol = []; // [{ urgent }] slobodni zadaci iz poslednjih 8 h koji su još slobodni
  const infoOf = {}; // taskId -> { urgent, status } (keš)
  const taskInfo = async (taskId) => {
    if (!taskId) return { urgent: false, status: null };
    if (!(taskId in infoOf)) {
      try { const t = await db.collection("tasks").doc(taskId).get(); infoOf[taskId] = t.exists ? { urgent: t.data().priority === "high", status: t.data().status || null } : { urgent: false, status: "deleted" }; }
      catch { infoOf[taskId] = { urgent: false, status: null }; }
    }
    return infoOf[taskId];
  };
  const isUrgentTask = async (taskId) => (await taskInfo(taskId)).urgent;
  const outbox = []; // { to: {uids}|{role}, exclude, title, body, tag, taskId, mark: {ref, data} }

  // 1) Obaveštenja za radnike i admine
  const notifs = await db.collection("notifications").where("at", ">=", sinceGroup).get();
  const pending = [];
  notifs.forEach((doc) => {
    const d = doc.data();
    if (d.read !== false || !d.toUid || !NOTIF_TEXT[d.type]) return;
    pending.push({ doc, d });
  });
  for (const { doc, d } of pending) {
    // Zastarelo: zadatak je obrisan ili završen (komentar na završenom zadatku ostaje važan)
    const st = (await taskInfo(d.taskId)).status;
    if (st === "deleted" || (st === "done" && d.type !== "comment")) continue;
    // Hitan zadatak dodeljen radniku dobija posebno obaveštenje
    const urgent = d.type === "assigned" && (await isUrgentTask(d.taskId));
    poolNotif.set(d.toUid, [...(poolNotif.get(d.toUid) || []), { urgent }]);
    if (d.pushed === true) continue;
    outbox.push({
      to: { uids: [d.toUid] },
      title: urgent ? "🔴 Hitan zadatak" : NOTIF_TEXT[d.type](d.fromName || "Admin"),
      body: urgent ? `Dodeljen je vama: ${d.taskTitle || ""}` : d.taskTitle || "",
      tag: doc.id, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } }, group: { urgent },
      open: d.type === "comment", // samo komentar vodi do zadatka, ostalo samo otvara aplikaciju
    });
  }

  // 2) Podsetnici (zakazano obaveštenje za dodeljen zadatak)
  const rem = await db.collection("tasks")
    .where("notifyAt", ">=", Timestamp.fromMillis(now - 6 * HOUR))
    .where("notifyAt", "<=", Timestamp.fromMillis(now)).get();
  rem.forEach((doc) => {
    const d = doc.data();
    const m = millis(d.notifyAt);
    if (!d.assignedTo || d.status === "done" || m == null || d.pushedNotifyAt === m) return;
    outbox.push({
      to: { uids: [d.assignedTo] }, title: "Podsetnik za zadatak", body: d.title || "",
      tag: `rz-rem-${d.assignedTo}-${doc.id}-${m}`, taskId: doc.id, mark: { ref: doc.ref, data: { pushedNotifyAt: m } },
      open: false,
    });
  });

  // 3) Novi slobodni zadaci. Zakazan zadatak (obaveštenje u budućnosti) ide radnicima tek kad to vreme dođe.
  const fresh = await db.collection("tasks").where("createdAt", ">=", sinceGroup).get();
  const sched = await db.collection("tasks")
    .where("notifyAt", ">=", sinceGroup).where("notifyAt", "<=", Timestamp.fromMillis(now)).get();
  const seenIds = new Set();
  const addFree = (doc) => {
    if (seenIds.has(doc.id)) return;
    seenIds.add(doc.id);
    const d = doc.data();
    if (d.assignmentType !== "volunteer" || d.assignedTo || d.status === "done") return;
    const at = millis(d.notifyAt);
    if (at != null && at > now) return; // zakazano: još nije vreme
    const urgent = d.priority === "high";
    poolVol.push({ urgent });
    if (d.pushedNew === true) return;
    outbox.push({
      to: { role: "worker" },
      title: urgent ? "🔴 Hitan zadatak (slobodan)" : "Novi slobodan zadatak",
      body: urgent ? `Slobodan je. ${d.title || ""}` : d.title || "",
      tag: `vol-${doc.id}`, taskId: doc.id, mark: { ref: doc.ref, data: { pushedNew: true } }, group: { urgent },
      open: false,
    });
  };
  fresh.forEach(addFree);
  sched.forEach(addFree);

  // 4) Admin: radnik je preuzeo ili završio zadatak
  const acts = await db.collection("activity").where("at", ">=", since).get();
  const actDocs = [];
  acts.forEach((doc) => actDocs.push(doc));
  for (const doc of actDocs) {
    const d = doc.data();
    if (d.pushed === true) continue;
    if (d.type === "comment") { // pitanje radnika adminu (ocene težine se ne računaju)
      if (!d.details || QUICK_REPLIES.includes(d.details)) continue;
      const st = STATUS_TEXT[(await taskInfo(d.taskId)).status];
      outbox.push({
        to: { role: "admin" }, exclude: d.actorId, onlyWorkerActor: d.actorId,
        title: "💬 Komentar radnika", body: `${d.actorName || "Radnik"}: ${String(d.details).slice(0, 120)}${st ? ` (zadatak: ${st})` : ""}`,
        tag: `adm-${doc.id}`, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } },
      });
      continue;
    }
    if (d.type !== "completed" && d.type !== "claimed") continue;
    const done = d.type === "completed";
    outbox.push({
      to: { role: "admin" }, exclude: d.actorId,
      title: done ? "✅ Zadatak završen" : "🙋 Zadatak preuzet",
      body: `${d.actorName || "Radnik"} je ${done ? "završio/la" : "preuzeo/la"} zadatak: ${d.taskTitle || ""}`,
      tag: `adm-${doc.id}`, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } },
    });
  }

  if (!outbox.length) { log("Nema novih obaveštenja."); return { sent: 0, events: 0 }; }

  // Primaoci: aktivni korisnici i tokeni telefona
  const roles = new Map();
  const known = new Set(); // svi postojeći nalozi (i deaktivirani)
  (await db.collection("users").get()).forEach((u) => { known.add(u.id); if (u.data().active === true) roles.set(u.id, u.data().role === "admin" ? "admin" : "worker"); });
  const tokens = new Map(); // uid -> [{ token, ref }]
  (await db.collection("pushTokens").get()).forEach((t) => {
    const uid = t.data().uid;
    if (!known.has(uid)) { t.ref.delete().catch(() => {}); return; } // nalog je obrisan: telefon se više ne vodi
    if (!tokens.has(uid)) tokens.set(uid, []);
    tokens.get(uid).push({ token: t.id, ref: t.ref });
  });

  let sent = 0;
  const deliver = async (targets, data) => {
    if (!targets.length) return;
    const res = await fcm.sendEachForMulticast({
      tokens: targets.map((x) => x.token), data,
      webpush: { headers: { Urgency: "high", TTL: "86400" } },
    });
    res.responses.forEach((r, i) => {
      if (r.success) { sent++; return; }
      const code = (r.error && r.error.code) || "";
      // Telefon se odjavio ili je token istekao: briše se da ne smeta.
      if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) {
        targets[i].ref.delete().catch(() => {});
      } else log(`Slanje nije uspelo (${code})`);
    });
  };
  // Komentar koji je napisao admin nije „pitanje radnika”: samo se označi kao obrađen
  for (let i = outbox.length - 1; i >= 0; i--) {
    const ev = outbox[i];
    if (ev.onlyWorkerActor && roles.get(ev.onlyWorkerActor) !== "worker") { await ev.mark.ref.update(ev.mark.data); outbox.splice(i, 1); }
  }
  const recipients = (ev) => (ev.to.uids || [...roles].filter(([, r]) => r === ev.to.role).map(([id]) => id))
    .filter((id) => roles.has(id) && id !== ev.exclude);

  // Svako obaveštenje stiže pojedinačno, sa nazivom svog zadatka. Samo ako ih je u istom krugu više od 3
  // (npr. admin je odjednom napravio mnogo zadataka), radnik dobija jedno obaveštenje sa brojem.
  const perUser = new Map(); // uid -> nova obaveštenja (grupisana vrsta)
  for (const ev of outbox) if (ev.group) for (const uid of recipients(ev)) perUser.set(uid, [...(perUser.get(uid) || []), ev]);
  const summaries = new Map(); // uid -> { hot, rest }
  for (const [uid, evs] of perUser) {
    if (evs.length > 3) {
      const hot = evs.filter((e) => e.group.urgent).length;
      summaries.set(uid, { hot, rest: evs.length - hot });
    }
  }
  const summarized = new Set(summaries.keys());
  // Broj za ikonicu aplikacije: nepročitana obaveštenja + novi slobodni zadaci iz ovog kruga, najmanje 1
  const newFree = (uid) => (perUser.get(uid) || []).filter((e) => String(e.tag).startsWith("vol-")).length;
  const badgeFor = (uid) => String(Math.max(1, (poolNotif.get(uid) || []).length + newFree(uid)));

  for (const ev of outbox) {
    const uids = recipients(ev).filter((id) => !(ev.group && summarized.has(id)));
    const byBadge = new Map(); // isti broj na ikonici -> jedno slanje svima
    for (const id of uids) { const b = badgeFor(id); byBadge.set(b, [...(byBadge.get(b) || []), ...(tokens.get(id) || [])]); }
    for (const [badge, targets] of byBadge) await deliver(targets, { title: ev.title, body: ev.body, tag: ev.tag, url: ev.open === false ? SITE : url(ev.taskId), badge });
    await ev.mark.ref.update(ev.mark.data); // označi i kad nema tokena, da se ne gomila
  }
  for (const [uid, c] of summaries) {
    const body = [c.hot ? `Hitnih: ${c.hot}` : "", c.rest ? `Običnih: ${c.rest}` : ""].filter(Boolean).join(" · ");
    await deliver(tokens.get(uid) || [], { title: `Novih obaveštenja: ${c.hot + c.rest}`, body, tag: "rz-sum", url: SITE, badge: String(c.hot + c.rest) });
  }
  log(`Obrađeno ${outbox.length} događaja, poslato ${sent} poruka.`);
  return { sent, events: outbox.length };
}
