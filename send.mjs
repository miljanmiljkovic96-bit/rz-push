// Ulazna tačka: povezuje se na Firebase pomoću ključa iz tajne FIREBASE_SERVICE_ACCOUNT.
// GitHub zakazane akcije pokreće tek na svakih ~45 min, pa jedno pokretanje radi skoro sat vremena
// i proverava nova obaveštenja na svaka 3 minuta. Oznake (`pushed`...) sprečavaju duplo slanje.
import admin from "firebase-admin";
import { run } from "./lib.mjs";

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.error("Nedostaje tajna FIREBASE_SERVICE_ACCOUNT."); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });

const EVERY = Number(process.env.RZ_EVERY_MS) || 3 * 60 * 1000;
const END = Date.now() + (Number(process.env.RZ_TOTAL_MS) || 50 * 60 * 1000);
const deps = { db: admin.firestore(), fcm: admin.messaging(), Timestamp: admin.firestore.Timestamp };

for (;;) {
  try { await run(deps); } catch (e) { console.error("Greška u proveri:", e && e.message ? e.message : e); }
  if (Date.now() + EVERY > END) break;
  await new Promise((r) => setTimeout(r, EVERY));
}
