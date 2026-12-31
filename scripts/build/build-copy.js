#!/usr/bin/env node
/**
 * Copia le risorse statiche in `dist/`. Usato da `pnpm run build`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..', '..');

// mkdir -p
function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// cp -r
function copyRecursive(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    mkdirp(dest);
    for (const file of fs.readdirSync(src)) {
      copyRecursive(path.join(src, file), path.join(dest, file));
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

// `config/` finisce in `dist/config`: la configurazione runtime si legge da lì.
const distConfig = path.join(root, 'dist', 'config');
mkdirp(distConfig);
copyRecursive(path.join(root, 'config'), distConfig);

console.log('✅ Build copy scripts completed');
