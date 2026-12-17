#!/usr/bin/env node
/**
 * Writes public/version.json from package.json before every build.
 *
 * Open pages fetch this static file while idle and reload when it names a
 * different version (src/lib/autoUpdate.ts). As a static asset it is served by
 * Cloudflare without running the Worker, so checks cost no Workers requests.
 * The file is generated, not committed (.gitignore).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'public', 'version.json');
fs.writeFileSync(out, `${JSON.stringify({ version })}\n`);
console.log(`[write-version] public/version.json -> ${version}`);
