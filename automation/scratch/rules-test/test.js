const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const fs = require('fs');
const path = require('path');

async function main() {
  const rules = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'firestore.rules'), 'utf8');
  const testEnv = await initializeTestEnvironment({
    projectId: 'glsc-rules-test',
    firestore: { rules, host: '127.0.0.1', port: 8080 },
  });

  // Seed data bypassing rules (admin context)
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection('managers').doc('t.duong@sushi-circle.de').set({ regions: ['ost', 'west'] });
    await db.collection('filialen').doc('402261').collection('urlaub').doc('test1').set({
      empId: '350544', name: 'Test West', filiale: '402261: R-Hilden', region: 'west', from: '2027-02-01', to: '2027-02-17', status: 'pending', created: '2026-12-22T10:49:09.938Z',
    });
    await db.collection('filialen').doc('999001').collection('urlaub').doc('test2').set({
      empId: '111111', name: 'Test Ost', filiale: '999001: Test Ost', region: 'ost', from: '2027-02-01', to: '2027-02-17', status: 'pending', created: '2026-12-22T10:49:09.938Z',
    });
    await db.collection('antrag').doc('a1').set({
      name: 'Test West Antrag', id: '350544', filiale: '402261: R-Hilden', region: 'west', von: '2027-02-01', bis: '2027-02-17', created: '2026-12-22T10:49:09.938Z',
    });
  });

  const managerCtx = testEnv.authenticatedContext('manager-uid-123', { email: 't.duong@sushi-circle.de' });
  const db = managerCtx.firestore();

  console.log('--- Test 1: collectionGroup(urlaub).where(region==west) ---');
  try {
    const snap = await db.collectionGroup('urlaub').where('region', '==', 'west').get();
    console.log('SUCCESS, docs:', snap.size);
    snap.forEach((d) => console.log(' -', d.id, JSON.stringify(d.data())));
  } catch (e) {
    console.log('FAILED:', e.message);
  }

  console.log('--- Test 2: collectionGroup(urlaub).where(region==ost) ---');
  try {
    const snap = await db.collectionGroup('urlaub').where('region', '==', 'ost').get();
    console.log('SUCCESS, docs:', snap.size);
  } catch (e) {
    console.log('FAILED:', e.message);
  }

  console.log('--- Test 3: collection(antrag).where(region==west) ---');
  try {
    const snap = await db.collection('antrag').where('region', '==', 'west').get();
    console.log('SUCCESS, docs:', snap.size);
  } catch (e) {
    console.log('FAILED:', e.message);
  }

  await testEnv.cleanup();
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
