import { initializeApp, type FirebaseOptions } from 'firebase/app';
import { doc, getFirestore, setDoc } from 'firebase/firestore';

function writeOut(line: string): void {
  process.stdout.write(`${line}\n`);
}

function loadFirebaseWebConfig(): FirebaseOptions | null {
  const rawJson = process.env.FIREBASE_WEB_CONFIG_JSON;
  if (rawJson && rawJson.trim().length > 0) {
    return JSON.parse(rawJson) as FirebaseOptions;
  }
  const apiKey = process.env.FIREBASE_WEB_API_KEY;
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const appId = process.env.FIREBASE_APP_ID;
  if (apiKey && projectId && appId) {
    return { apiKey, projectId, appId };
  }
  return null;
}

async function main(): Promise<void> {
  let config: FirebaseOptions | null;
  try {
    config = loadFirebaseWebConfig();
  } catch {
    writeOut('CLIENT_WRITE_ERROR reason=INVALID_FIREBASE_WEB_CONFIG_JSON');
    process.exit(1);
    return;
  }

  if (!config) {
    writeOut(
      'CLIENT_WRITE_MISSING_ENV required=FIREBASE_WEB_CONFIG_JSON (or FIREBASE_WEB_API_KEY, FIREBASE_PROJECT_ID, FIREBASE_APP_ID)',
    );
    process.exit(1);
    return;
  }

  const app = initializeApp(config);
  const db = getFirestore(app);

  try {
    await setDoc(doc(db, 'spike_s0', 'client_probe'), {
      probe: true,
      source: 'client_sdk',
    });
    writeOut('CLIENT_WRITE_UNEXPECTED_OK firestore_rules_did_not_deny');
    process.exit(1);
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'UNKNOWN';
    const message = err instanceof Error ? err.message : '';
    if (code === 'permission-denied' || message.includes('PERMISSION_DENIED')) {
      writeOut(`CLIENT_WRITE_BLOCKED code=${code}`);
      process.exit(0);
      return;
    }
    writeOut(`CLIENT_WRITE_ERROR code=${code}`);
    process.exit(1);
  }
}

void main();
