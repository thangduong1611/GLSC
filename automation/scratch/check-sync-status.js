const { getDb } = require('../src/firestore-client');
async function main() {
  const db = getDb();
  const doc = await db.collection('sync_status').doc('skovik-upload').get();
  console.log('sync_status/skovik-upload:', doc.exists ? JSON.stringify(doc.data(), null, 2) : 'KHÔNG TỒN TẠI');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
