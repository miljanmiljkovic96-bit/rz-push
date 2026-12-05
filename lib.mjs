// Logika slanja push obaveštenja. Ne zavisi od firebase-admin paketa (baza i FCM se prosleđuju),
// pa se može probati na lažnoj bazi (test.mjs).
//
// Šta se šalje (isto kao što aplikacija pokazuje dok je otvorena):
//   1. obaveštenja iz kolekcije `notifications` (zadatak dodeljen, komentar, vraćen u rad)
//   2. podsetnici (`notifyAt`) za zadatke dodeljene radniku
//   3. novi slobodni zadaci: svim radnicima (hitan: poseban naslov; hitan dodeljen: „Hitan zadatak“ samo tom radniku)
//   4. admin: radnik je preuzeo ili završio zadatak: svim adminima (osim onoga ko je to uradio)
// Da se ništa ne pošalje dvaput, upisuje se oznaka (`pushed`, `pushedNew`, `pushedNotifyAt`).

export const SITE = "https://radni-zadaci.web.app/";
const HOUR = 3600 * 1000;

const NOTIF_TEXT = {
  assigned: (n) => `${n} vam je dodelio/la zadatak`,
  comment: (n) => `${n} je komentarisao/la`,
  reopened: (n) => `${n} je vratio/la zadatak u rad`,
};

const url = (taskId) => `${SITE}#/zadatak/${encodeURIComponent(taskId)}`;
const millis = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : null);

export async function run({ db, fcm, Timestamp, now = Date.now(), log = console.log }) {
  const since = Timestamp.fromMillis(now - 3 * HOUR);
  const outbox = []; // { to: {uids}|{role}, exclude, title, body, tag, taskId, mark: {ref, data} }

  // 1) Obaveštenja za radnike i admine
  const notifs = await db.collection("notifications").where("at", ">=", since).get();
  const pending = [];
  notifs.forEach((doc) => {
    const d = doc.data();
    if (d.read !== false || d.pushed === true || !d.toUid) return;
    if (!NOTIF_TEXT[d.type]) return;
    pending.push({ doc, d });
  });
  for (const { doc, d } of pending) {
    // Hitan zadatak dodeljen radniku dobija posebno obaveštenje
    let urgent = false;
    if (d.type === "assigned" && d.taskId) {
      try { const t = await db.collection("tasks").doc(d.taskId).get(); urgent = !!(t.exists && t.data().priority === "high"); } catch { /* običan tekst */ }
    }
    outbox.push({
      to: { uids: [d.toUid] },
      title: urgent ? "🔴 Hitan zadatak" : NOTIF_TEXT[d.type](d.fromName || "Admin"),
      body: urgent ? `Dodeljen je vama: ${d.taskTitle || ""}` : d.taskTitle || "",
      tag: doc.id, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } }, group: { urgent },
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
    });
  });

  // 3) Novi slobodni zadaci
  const fresh = await db.collection("tasks").where("createdAt", ">=", since).get();
  fresh.forEach((doc) => {
    const d = doc.data();
    if (d.assignmentType !== "volunteer" || d.assignedTo || d.status === "done" || d.pushedNew === true) return;
    const urgent = d.priority === "high";
    outbox.push({
      to: { role: "worker" },
      title: urgent ? "🔴 Hitan zadatak (slobodan)" : "Novi slobodan zadatak",
      body: urgent ? `Slobodan je. ${d.title || ""}` : d.title || "",
      tag: `vol-${doc.id}`, taskId: doc.id, mark: { ref: doc.ref, data: { pushedNew: true } }, group: { urgent },
    });
  });

  // 4) Admin: radnik je preuzeo ili završio zadatak
  const acts = await db.collection("activity").where("at", ">=", since).get();
  acts.forEach((doc) => {
    const d = doc.data();
    if ((d.type !== "completed" && d.type !== "claimed") || d.pushed === true) return;
    const done = d.type === "completed";
    outbox.push({
      to: { role: "admin" }, exclude: d.actorId,
      title: done ? "✅ Zadatak završen" : "🙋 Zadatak preuzet",
      body: `${d.actorName || "Radnik"} je ${done ? "završio/la" : "preuzeo/la"} zadatak: ${d.taskTitle || ""}`,
      tag: `adm-${doc.id}`, taskId: d.taskId, mark: { ref: doc.ref, data: { pushed: true } },
    });
  });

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
  const recipients = (ev) => (ev.to.uids || [...roles].filter(([, r]) => r === ev.to.role).map(([id]) => id))
    .filter((id) => roles.has(id) && id !== ev.exclude);

  // Ako je jednom radniku stiglo više novih zadataka odjednom (npr. nije ulazio par dana),
  // dobija jedno obaveštenje sa brojem hitnih i običnih umesto po jedno za svaki.
  const perUser = new Map(); // uid -> [group events]
  for (const ev of outbox) if (ev.group) for (const uid of recipients(ev)) perUser.set(uid, [...(perUser.get(uid) || []), ev]);
  const summarized = new Set([...perUser].filter(([, l]) => l.length >= 2).map(([uid]) => uid));

  for (const ev of outbox) {
    const uids = recipients(ev).filter((id) => !(ev.group && summarized.has(id)));
    await deliver(uids.flatMap((id) => tokens.get(id) || []), { title: ev.title, body: ev.body, tag: ev.tag, url: url(ev.taskId) });
    await ev.mark.ref.update(ev.mark.data); // označi i kad nema tokena, da se ne gomila
  }
  for (const uid of summarized) {
    const list = perUser.get(uid);
    const hot = list.filter((e) => e.group.urgent).length, rest = list.length - hot;
    const body = [hot ? `Hitnih: ${hot}` : "", rest ? `Običnih: ${rest}` : ""].filter(Boolean).join(" · ");
    await deliver(tokens.get(uid) || [], { title: `Novih obaveštenja: ${list.length}`, body, tag: "rz-sum", url: `${SITE}#/moji` });
  }
  log(`Obrađeno ${outbox.length} događaja, poslato ${sent} poruka.`);
  return { sent, events: outbox.length };
}
