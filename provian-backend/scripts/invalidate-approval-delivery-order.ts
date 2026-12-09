/** Run when returning traffic to an image that does not write the approval delivery index. */
import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { APPROVAL_DELIVERY_ORDER, APPROVAL_DELIVERY_STATE } from '../src/core/commons/agent-delivery';

async function main(): Promise<void> {
  if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('This operator script requires the live relay database');
  const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: 'provian-ai' }), 'relay');
  try {
    await db.collection(APPROVAL_DELIVERY_STATE).doc(APPROVAL_DELIVERY_ORDER).delete();
    console.log('Invalidated the approval delivery index certificate');
  } finally {
    await db.terminate();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
