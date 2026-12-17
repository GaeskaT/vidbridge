#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createApp } from './src/app.js';
import { bestLanIp, lanIps } from './src/util.js';

const port = Number.parseInt(process.env.PORT || process.env.VIDBRIDGE_PORT || '8099', 10) || 8099;
const app = await createApp();

try {
  await app.listen(port, '0.0.0.0');
} catch (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Close the other app or start with a different port, e.g. PORT=${port + 1} npm start`);
    process.exit(1);
  }
  throw err;
}

const ips = lanIps();
console.log('');
console.log('  VidBridge is running');
console.log(`  PC dashboard : http://localhost:${port}/`);
if (ips.length) {
  for (const ip of ips) console.log(`  TV portal    : http://${ip}:${port}/tv`);
  if (ips.length > 1) console.log(`  (primary LAN IP: ${bestLanIp()})`);
} else {
  console.log(`  TV portal    : http://<this-PC-LAN-IP>:${port}/tv  (no LAN address detected)`);
}
console.log('  Keep this window open while your TVs are connected.');
console.log('');

// The desktop shortcut / start.cmd set VIDBRIDGE_OPEN=1 so the dashboard opens once the server is up.
if (process.env.VIDBRIDGE_OPEN === '1') {
  const url = `http://localhost:${port}/`;
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch {}
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await app.close();
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
