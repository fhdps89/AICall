import fs from 'node:fs';
import { initializeApp, type FirebaseOptions } from 'firebase/app';
import { doc, getFirestore, setDoc } from 'firebase/firestore';

function writeOut(line: string): void {
  process.stdout.write(`${line}\n`);
}

// The web config comes from a JSON file path given as the first argument, not from process.env,
// so AI Studio does not treat Firebase project settings as secrets the app must be given.
function loadFirebaseWebConfig(configPath: string | undefined): FirebaseOptions | null {
  if (!configPath) {
    return null;
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseOptions;
}

async function main(): Promise<void> {
  let config: FirebaseOptions | null;
  try {
    config = loadFirebaseWebConfig(process.argv[2]);
  } catch {
    writeOut('CLIENT_WRITE_ERROR reason=INVALID_FIREBASE_WEB_CONFIG_FILE');
    process.exit(1);
    return;
  }

  if (!config) {
    writeOut('CLIENT_WRITE_MISSING_ARG required=<path to Firebase web config JSON file>');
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
