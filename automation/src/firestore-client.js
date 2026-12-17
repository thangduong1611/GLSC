require('dotenv').config();
const admin = require('firebase-admin');

function getDb() {
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: process.env.FIREBASE_PROJECT_ID,
      // Nur für cleanup-theke-fotos.js (admin.storage().bucket()) gebraucht —
      // ohne gesetzte Variable bleibt das Verhalten für alle anderen
      // Skripte unverändert (storageBucket: undefined wird von
      // initializeApp ignoriert).
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    });
  }
  return admin.firestore();
}

module.exports = { getDb, admin };
