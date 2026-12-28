const { getDb } = require('../src/firestore-client');

async function main() {
  const db = getDb();
  const snap = await db.collection('receipts').get();
  const items = [];
  snap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
  const dec = items.filter((d) => (d.createdAt || '').slice(0, 7) === '2026-12');
  console.log('Tổng số hóa đơn tháng 12/2026:', dec.length);
  const byStatus = {};
  dec.forEach((d) => { byStatus[d.status || '?'] = (byStatus[d.status || '?'] || 0) + 1; });
  console.log('Theo trạng thái:', byStatus);
  console.log('');
  const missing = dec.filter((d) => d.status === 'new').sort((a, b) => (a.createdAt || '') < (b.createdAt || '') ? -1 : 1);
  console.log('=== CHƯA tải lên Skovik (status=new), tổng', missing.length, '===');
  missing.forEach((d) => {
    console.log(`${d.createdAt} | ${d.region} | ${d.filiale} | ${d.empName} | ${d.amount != null ? d.amount.toFixed(2) + ' €' : '—'} | ${d.note || ''} | id=${d.id}`);
  });
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
