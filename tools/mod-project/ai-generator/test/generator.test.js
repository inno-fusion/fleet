'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createServer } = require('../server');
const { createRuntime, gatewayModelFor, toGatewayBody } = require('../runtime');
const { prepare, ROUTER_FILE, ROUTER_TIMEOUT_FROM_ENV } = require('../prepare');

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WEBSITE_DIR = path.join(REPO_ROOT, 'website');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

// An LLM gateway that lists models and answers /v1/messages with the given text, recording each call.
async function fakeGateway(reply = () => 'ok') {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [
          { id: 'gpt-6.1-sol', meta: { mode: 'chat', provider: 'chatgpt' } },
          { id: 'glm-5.3', meta: { mode: 'chat', provider: 'ollama_chat' } },
          { id: 'deepseek-v4.1-flash', meta: { mode: 'chat', provider: 'deepseek' } },
          { id: 'text-embedding-4', meta: { mode: 'embedding', provider: 'openai' } },
        ] }));
        return;
      }
      const data = JSON.parse(body);
      calls.push({ headers: req.headers, body: data });
      res.end(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply(data) }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

function settingsFor(gateway, overrides = {}) {
  return {
    gatewayUrl: gateway.url,
    apiKey: '',
    model: 'gpt-6.1-sol',
    fastModel: 'deepseek-v4.1-flash',
    allowedModels: [],
    metadataKey: 'meta',
    callTimeoutMs: 5000,
    websiteDir: WEBSITE_DIR,
    log: quiet,
    ...overrides,
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('lists the gateway chat models, narrowed to AI_MODELS', async (t) => {
  const gateway = await fakeGateway();
  const app = await listen(createServer(settingsFor(gateway, { allowedModels: ['gpt-6.1-sol', 'glm-5.3', 'text-embedding-4'] })));
  t.after(() => Promise.all([app.close(), gateway.close()]));

  const res = await fetch(app.url + '/models');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    models: [{ id: 'gpt-6.1-sol', provider: 'chatgpt' }, { id: 'glm-5.3', provider: 'ollama_chat' }],
    default_model: 'gpt-6.1-sol',
    fast_model: 'deepseek-v4.1-flash',
  });
});

test('answers only the three AI paths Fleet calls', async (t) => {
  const gateway = await fakeGateway();
  const app = await listen(createServer(settingsFor(gateway)));
  t.after(() => Promise.all([app.close(), gateway.close()]));

  for (const [method, pathname] of [['POST', '/api/profile-generator/v1/register'], ['GET', '/api/profile-generator/v1/profile'], ['POST', '/v1/messages']]) {
    const res = await fetch(app.url + pathname, { method, body: method === 'POST' ? '{}' : undefined });
    assert.equal(res.status, 404, pathname);
  }
  assert.equal((await fetch(app.url + '/healthz')).status, 200);
  assert.equal(gateway.calls.length, 0);
});

test('refuses a model the gateway does not offer, or a malformed name, before calling it', async (t) => {
  const gateway = await fakeGateway();
  const app = await listen(createServer(settingsFor(gateway, { allowedModels: ['gpt-6.1-sol'] })));
  t.after(() => Promise.all([app.close(), gateway.close()]));

  for (const model of ['glm-5.3', 'gpt 6; rm']) {
    const res = await fetch(app.url + '/api/v1/get-human-interpretation-from-osquery-sql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-ai-model': model },
      body: JSON.stringify({ sql: 'SELECT 1;' }),
    });
    assert.equal(res.status, 400, model);
    assert.equal((await res.json()).error, 'invalidModel');
  }
  assert.equal(gateway.calls.length, 0);
});

test("describes a policy with the website's own code, the fast model and the gateway's key", async (t) => {
  const gateway = await fakeGateway(() => '{"risks": "Unencrypted disk.", "whatWillHappenDuringMaintenance": "FileVault gets turned on."}');
  const app = await listen(createServer(settingsFor(gateway, { apiKey: 'gateway-key' })));
  t.after(() => Promise.all([app.close(), gateway.close()]));

  const res = await fetch(app.url + '/api/v1/get-human-interpretation-from-osquery-sql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sql: 'SELECT 1 FROM disk_encryption WHERE encrypted = 1;' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { risks: 'Unencrypted disk.', whatWillProbablyHappenDuringMaintenance: 'FileVault gets turned on.' });
  assert.equal(gateway.calls.length, 1);
  const [{ headers, body }] = gateway.calls;
  assert.equal(body.model, 'deepseek-v4.1-flash');
  assert.equal(headers.authorization, 'Bearer gateway-key');
  assert.equal(headers['x-api-key'], undefined);
  assert.match(body.messages[0].content, /disk_encryption/);
});

test('sends strong-model calls to the picked model and the rest to the fast model, across lazy helper calls', async (t) => {
  const gateway = await fakeGateway((body) => body.model);
  const websiteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-generator-site-'));
  t.after(() => gateway.close());
  fs.mkdirSync(path.join(websiteDir, 'api', 'helpers', 'http'), { recursive: true });
  fs.mkdirSync(path.join(websiteDir, 'api', 'controllers'), { recursive: true });
  fs.writeFileSync(path.join(websiteDir, 'api', 'controllers', 'two-calls.js'), `
module.exports = {
  inputs: { url: { type: 'string', defaultsTo: 'https://api.anthropic.com/v1/messages' } },
  exits: {},
  fn: async function ({ url }) {
    const post = (model) => sails.helpers.http.post(url, { model, max_tokens: 10, messages: [], thinking: { type: 'disabled' } }, {});
    const strong = await post('claude-sonnet-5-5');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const fast = await post('claude-haiku-5-5');
    return { strong: strong.content[0].text, fast: fast.content[0].text };
  },
};`);
  const runtime = createRuntime(settingsFor(gateway, { websiteDir }));

  assert.deepEqual(await runtime.runAction('two-calls', {}, { model: 'glm-5.3' }), { status: 200, body: { strong: 'glm-5.3', fast: 'deepseek-v4.1-flash' } });
  assert.deepEqual(await runtime.runAction('two-calls', {}), { status: 200, body: { strong: 'gpt-6.1-sol', fast: 'deepseek-v4.1-flash' } });
  assert.equal(gateway.calls[0].body.thinking, undefined, 'Anthropic-only fields are dropped for other providers');

  const refused = await runtime.runAction('two-calls', { url: 'https://example.com/v1/messages' });
  assert.equal(refused.status, 500);
  assert.equal(gateway.calls.length, 4);
});

test('maps upstream models and strips Anthropic-only fields', () => {
  const settings = { model: 'gpt-6.1-sol', fastModel: 'deepseek-v4.1-flash' };
  assert.equal(gatewayModelFor('claude-sonnet-5-5', settings, 'glm-5.3'), 'glm-5.3');
  assert.equal(gatewayModelFor('claude-opus-4-8', settings), 'gpt-6.1-sol');
  assert.equal(gatewayModelFor('claude-haiku-4-5', settings, 'glm-5.3'), 'deepseek-v4.1-flash');
  assert.equal(gatewayModelFor('claude-haiku-4-5', { model: 'gpt-6.1-sol' }), 'gpt-6.1-sol');

  const upstream = {
    model: 'claude-sonnet-5-5',
    thinking: { type: 'between_tools' },
    output_config: { effort: 'low' },
    system: [{ type: 'text', text: 'index', cache_control: { type: 'ephemeral', ttl: '1h' } }],
  };
  assert.deepEqual(toGatewayBody(upstream, 'glm-5.3'), { model: 'glm-5.3', system: [{ type: 'text', text: 'index' }] });
  assert.deepEqual(toGatewayBody(upstream, 'claude-sonnet-5-5'), upstream);
  assert.equal(upstream.system[0].cache_control.ttl, '1h', 'the caller\'s request is left alone');
});

test("prepare copies the website code and makes only the router's timeout configurable", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-generator-context-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  prepare(REPO_ROOT, out);

  for (const file of ['Dockerfile', 'LICENSE', 'package-lock.json', 'server.js', 'website/api/controllers/profile-generator/generate-one-profile.js', 'website/profile-generator/schema/apple-payload-manifests.json']) {
    assert.ok(fs.existsSync(path.join(out, file)), file);
  }
  const router = fs.readFileSync(path.join(out, 'website', ROUTER_FILE), 'utf8');
  assert.ok(router.includes(ROUTER_TIMEOUT_FROM_ENV));
  assert.equal(router.replace(ROUTER_TIMEOUT_FROM_ENV, 'const ROUTER_TIMEOUT_MS = 5000;'), fs.readFileSync(path.join(WEBSITE_DIR, ROUTER_FILE), 'utf8'));
  assert.throws(() => prepare(REPO_ROOT, out), /must be empty/);
});
