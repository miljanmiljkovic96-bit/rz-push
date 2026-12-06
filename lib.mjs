// Logika slanja push obaveštenja. Ne zavisi od firebase-admin paketa (baza i FCM se prosleđuju),
// pa se može probati na lažnoj bazi (test.mjs).
//
// Šta se šalje (isto kao što aplikacija pokazuje dok je otvorena):
//   1. obaveštenja iz kolekcije `notifications` (zadatak dodeljen, komentar, vraćen u rad)
//   2. podsetnici (`notifyAt`) za zadatke dodeljene radniku
//   3. novi slobodni zadaci: svim radnicima (hitan: poseban naslov; hitan dodeljen: „Hitan zadatak“ samo tom radniku)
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

  // 3) Novi slobodni zadaci
  const fresh = await db.collection("tasks").where("createdAt", ">=", sinceGroup).get();
  fresh.forEach((doc) => {
    const d = doc.data();
    if (d.assignmentType !== "volunteer" || d.assignedTo || d.status === "done") return;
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
  });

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
  (await db.collection("users").where("active", "==", true).get()).forEach((u) => roles.set(u.id, u.data().role === "admin" ? "admin" : "worker"));
  const tokens = new Map(); // uid -> [{ token, ref }]
  (await db.collection("pushTokens").get()).forEach((t) => {
    const uid = t.data().uid;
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

  // Ako radnik još nije otvorio prethodne (npr. nije ulazio par dana), a stigao je novi zadatak u roku od 8 h,
  // dobija jedno obaveštenje sa brojem hitnih i običnih umesto po jedno za svaki.
  const perUser = new Map(); // uid -> nova obaveštenja (grupisana vrsta)
  for (const ev of outbox) if (ev.group) for (const uid of recipients(ev)) perUser.set(uid, [...(perUser.get(uid) || []), ev]);
  const summaries = new Map(); // uid -> { hot, rest }
  for (const uid of perUser.keys()) {
    const pool = [...(poolNotif.get(uid) || []), ...(roles.get(uid) === "worker" ? poolVol : [])];
    if (pool.length >= 2) {
      const hot = pool.filter((p) => p.urgent).length;
      summaries.set(uid, { hot, rest: pool.length - hot });
    }
  }
  const summarized = new Set(summaries.keys());
  // Broj za ikonicu aplikacije: nepročitana obaveštenja (+ slobodni zadaci za radnike), najmanje 1
  const badgeFor = (uid) => String(Math.max(1, (poolNotif.get(uid) || []).length + (roles.get(uid) === "worker" ? poolVol.length : 0)));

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
