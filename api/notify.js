import admin from "firebase-admin";

if (!admin.apps.length) {
  const privateKey = process.env.FIREBASE_PRIVATE_KEY_B64
    ? Buffer.from(process.env.FIREBASE_PRIVATE_KEY_B64, "base64").toString("utf-8").trim() + "\n"
    : (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");

  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: (process.env.FIREBASE_PROJECT_ID || "").trim(),
      clientEmail: (process.env.FIREBASE_CLIENT_EMAIL || "").trim(),
      privateKey,
    }),
    databaseURL: "https://cinste-5e134-default-rtdb.europe-west1.firebasedatabase.app/",
  });
}

const MAX_RECIPIENTS = 30;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    // 1. Autentificare: cerem ID token-ul Firebase al celui care trimite
    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!idToken) {
      res.status(401).json({ error: "Lipsește autentificarea" });
      return;
    }
    let caller;
    try {
      caller = await admin.auth().verifyIdToken(idToken);
    } catch (e) {
      res.status(401).json({ error: "Token invalid" });
      return;
    }

    // 2. Validare input
    const { groupId, recipients, title, body } = req.body || {};
    if (typeof groupId !== "string" || !groupId || !Array.isArray(recipients) || recipients.length === 0) {
      res.status(400).json({ error: "Date lipsă" });
      return;
    }
    const recipientUids = [...new Set(recipients.filter((u) => typeof u === "string" && u))].slice(0, MAX_RECIPIENTS);

    // 3. Doar membrii grupului pot notifica, și doar alți membri ai aceluiași grup
    const db = admin.database();
    const membersSnap = await db.ref(`groups/${groupId}/members`).get();
    const members = membersSnap.val() || {};
    if (!members[caller.uid]) {
      res.status(403).json({ error: "Nu ești membru în acest grup" });
      return;
    }
    const validUids = recipientUids.filter((u) => members[u]);

    // 4. Token-urile se citesc pe server, nu vin de la client
    const tokenOwners = []; // [{ uid, token }]
    await Promise.all(
      validUids.map(async (uid) => {
        const snap = await db.ref(`users/${uid}/fcmTokens`).get();
        Object.keys(snap.val() || {}).forEach((token) => tokenOwners.push({ uid, token }));
      })
    );
    if (tokenOwners.length === 0) {
      res.status(200).json({ success: true, successCount: 0, failureCount: 0 });
      return;
    }

    const message = {
      notification: {
        title: String(title || "Caietul de cinste").slice(0, 100),
        body: String(body || "").slice(0, 300),
      },
      tokens: tokenOwners.map((t) => t.token),
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    console.log(`Notify: ${response.successCount} succes, ${response.failureCount} eșec din ${tokenOwners.length} token-uri`);

    // 5. Curățăm token-urile moarte/în format vechi
    const dead = [];
    response.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error?.code;
        console.log(`Token eșuat [${i}]: ${tokenOwners[i].token.slice(0, 20)}... -> ${code} ${r.error?.message}`);
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token" || code === "messaging/invalid-argument") {
          dead.push(tokenOwners[i]);
        }
      }
    });
    await Promise.all(dead.map(({ uid, token }) => db.ref(`users/${uid}/fcmTokens/${token}`).remove().catch(() => {})));

    res.status(200).json({ success: true, successCount: response.successCount, failureCount: response.failureCount });
  } catch (e) {
    console.log("Notify eroare fatală:", e.message);
    res.status(500).json({ error: "Eroare server" });
  }
}
