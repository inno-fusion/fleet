'use strict';

// Writes the AI generator's Docker build context: this service plus the fleetdm.com website code it runs, copied
// from the same Fleet commit. One line of that code changes: the Apple request router gives up after 5 seconds,
// a budget sized for Anthropic's prompt cache that self-hosted models miss, so AI_ROUTER_TIMEOUT_MS can raise it.
//
// Usage: node prepare.js <Fleet repository root> <new or empty output directory>

const fs = require('node:fs');
const path = require('node:path');

const SERVICE_FILES = ['package.json', 'package-lock.json', 'runtime.js', 'server.js', 'Dockerfile'];
const WEBSITE_PATHS = [
  'api/helpers',
  'api/controllers/profile-generator',
  'api/controllers/get-human-interpretation-from-osquery-sql.js',
  'profile-generator/schema',
];
const ROUTER_FILE = 'api/helpers/route-apple-configuration-profile-request.js';
const ROUTER_TIMEOUT = 'const ROUTER_TIMEOUT_MS = 5000;';
const ROUTER_TIMEOUT_FROM_ENV = 'const ROUTER_TIMEOUT_MS = Number(process.env.AI_ROUTER_TIMEOUT_MS) || 5000;';

function replaceOnce(file, from, to) {
  const text = fs.readFileSync(file, 'utf8');
  const count = text.split(from).length - 1;
  if (count !== 1) {
    throw new Error(`${file}: expected "${from}" once but found it ${count} times. Upstream changed the router, so update prepare.js.`);
  }
  fs.writeFileSync(file, text.replace(from, to));
}

function prepare(repoRoot, outDir) {
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length) {
    throw new Error(`${outDir} must be empty`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of SERVICE_FILES) {
    fs.copyFileSync(path.join(__dirname, name), path.join(outDir, name));
  }
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE'));
  for (const rel of WEBSITE_PATHS) {
    fs.cpSync(path.join(repoRoot, 'website', rel), path.join(outDir, 'website', rel), { recursive: true });
  }
  replaceOnce(path.join(outDir, 'website', ROUTER_FILE), ROUTER_TIMEOUT, ROUTER_TIMEOUT_FROM_ENV);
}

if (require.main === module) {
  const [repoRoot, outDir] = process.argv.slice(2);
  if (!repoRoot || !outDir) {
    console.error('Usage: node prepare.js <Fleet repository root> <new or empty output directory>');
    process.exit(2);
  }
  prepare(path.resolve(repoRoot), path.resolve(outDir));
}

module.exports = { prepare, ROUTER_FILE, ROUTER_TIMEOUT_FROM_ENV };
