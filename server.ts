import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startSpikeServer } from './spikes/s0-1/main.js';

export function aisPublicIndexPath(
  here = path.dirname(fileURLToPath(import.meta.url)),
): string {
  return path.join(here, 'index.html');
}

export function createAisStartOptions(
  here = path.dirname(fileURLToPath(import.meta.url)),
): { publicIndexPath: string } {
  return { publicIndexPath: aisPublicIndexPath(here) };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  void startSpikeServer(createAisStartOptions());
}
