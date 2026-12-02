// Ulazna tačka: povezuje se na Firebase pomoću ključa iz tajne FIREBASE_SERVICE_ACCOUNT.
import admin from "firebase-admin";
import { run } from "./lib.mjs";

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.error("Nedostaje tajna FIREBASE_SERVICE_ACCOUNT."); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });

await run({ db: admin.firestore(), fcm: admin.messaging(), Timestamp: admin.firestore.Timestamp });
