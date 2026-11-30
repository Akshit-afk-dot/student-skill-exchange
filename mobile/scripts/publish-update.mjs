/* global process, console */
/**
 * Publishes an over-the-air update to installed apps, with no new APK.
 *
 *   npm run update -- "Fix the session screen"            (to the preview channel)
 *   npm run update -- "Fix the session screen" production
 *
 * Only JavaScript and images travel this way. A change to native code (a new library,
 * permissions, app.json plugins, icons) needs a new build, and with it a new `version` in
 * app.json: updates only reach builds of the same version (runtimeVersion "appVersion").
 *
 * The build profile's env from eas.json is passed along, but eas-cli does not always
 * inline it into updates. The server address does not depend on it: release bundles fall
 * back to `extra.releaseApiUrl` in app.json (see src/api/client.ts).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [message, channel = 'preview'] = process.argv.slice(2);

if (!message) {
  console.error('Say what changed: npm run update -- "Fix the session screen" [preview|production]');
  process.exit(1);
}

const eas = JSON.parse(fs.readFileSync(path.join(root, 'eas.json'), 'utf8'));
const profile = Object.values(eas.build).find((p) => p.channel === channel);
if (!profile) {
  console.error(`No build profile in eas.json uses the channel "${channel}".`);
  process.exit(1);
}

// The shell (needed for npx on Windows) splits on spaces, so each argument is quoted.
const quote = (arg) => `"${String(arg).replace(/"/g, '\\"')}"`;
const args = ['eas-cli@latest', 'update', '--channel', channel, '--message', message, '--non-interactive'];
const result = spawnSync('npx', args.map(quote), {
  cwd: root,
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, ...(profile.env ?? {}) },
});
process.exit(result.status ?? 1);
