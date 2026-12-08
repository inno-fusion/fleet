'use strict';

// Internal HTTP service that answers Fleet's AI requests (configuration profile generation, profile names and
// descriptions, policy descriptions) with the fleetdm.com website's own code from this Fleet release, using a
// self-hosted LLM gateway. Fleet reaches it with FLEET_AI_GENERATOR_URL; keep it on an internal network.
//
// Settings: AI_GATEWAY_URL and AI_MODEL (required), AI_FAST_MODEL, AI_MODELS (comma-separated allowlist),
// AI_GATEWAY_API_KEY, AI_GATEWAY_METADATA_KEY, AI_CALL_TIMEOUT_MS, AI_ROUTER_TIMEOUT_MS (read by the website
// code, see prepare.js), AI_WEBSITE_DIR, PORT and AI_DEBUG.

const http = require('node:http');
const path = require('node:path');
const { createRuntime } = require('./runtime');

const MAX_BODY_BYTES = 64 * 1024;
const MODEL_ID = /^[A-Za-z0-9._:/@-]{1,128}$/;

function positiveNumber(env, name, fallback) {
  const value = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return value;
}

function settingsFromEnv(env) {
  const log = {
    info: (...a) => console.log(new Date().toISOString(), 'info', ...a),
    warn: (...a) => console.warn(new Date().toISOString(), 'warn', ...a),
    error: (...a) => console.error(new Date().toISOString(), 'error', ...a),
    debug: env.AI_DEBUG ? (...a) => console.log(new Date().toISOString(), 'debug', ...a) : () => {},
  };
  const gatewayUrl = String(env.AI_GATEWAY_URL || '').replace(/\/+$/, '');
  if (!gatewayUrl) {
    throw new Error('AI_GATEWAY_URL is required (for example http://llm-gateway:4000).');
  }
  if (!env.AI_MODEL) {
    throw new Error('AI_MODEL is required: the gateway model that generates profiles.');
  }
  return {
    gatewayUrl,
    apiKey: env.AI_GATEWAY_API_KEY || '',
    model: env.AI_MODEL,
    fastModel: env.AI_FAST_MODEL || '',
    allowedModels: String(env.AI_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean),
    metadataKey: env.AI_GATEWAY_METADATA_KEY || '',
    callTimeoutMs: positiveNumber(env, 'AI_CALL_TIMEOUT_MS', 120000),
    websiteDir: env.AI_WEBSITE_DIR || path.join(__dirname, 'website'),
    port: positiveNumber(env, 'PORT', 8080),
    log,
  };
}

function createServer(settings, fetchImpl = fetch) {
  const runtime = createRuntime(settings, fetchImpl);
  let modelCache = { at: 0, models: null };

  // Chat models the gateway offers, narrowed to AI_MODELS when set. Cached briefly so a page load that asks
  // for the list and then generates does not ask the gateway twice.
  async function listModels() {
    if (modelCache.models && Date.now() - modelCache.at < 60000) {
      return modelCache.models;
    }
    const headers = settings.apiKey ? { authorization: 'Bearer ' + settings.apiKey } : {};
    const res = await fetchImpl(settings.gatewayUrl + '/v1/models', { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      throw new Error(`gateway /v1/models returned ${res.status}`);
    }
    const data = (await res.json()).data || [];
    // Some gateways describe each model in a nested object (AI_GATEWAY_METADATA_KEY); a model without a mode is kept.
    const meta = (m) => (settings.metadataKey && m[settings.metadataKey]) || {};
    let models = data
      .filter((m) => m && typeof m.id === 'string' && ['chat', 'responses', undefined].includes(m.mode || meta(m).mode))
      .map((m) => ({ id: m.id, provider: meta(m).provider || m.owned_by || '' }));
    if (settings.allowedModels.length) {
      models = models.filter((m) => settings.allowedModels.includes(m.id));
    }
    modelCache = { at: Date.now(), models };
    return models;
  }

  async function requestedModel(req) {
    const header = req.headers['x-fleet-ai-model'];
    if (!header) {
      return { model: undefined };
    }
    if (!MODEL_ID.test(header)) {
      return { error: 'invalid model name' };
    }
    const models = await listModels();
    if (!models.some((m) => m.id === header)) {
      return { error: `model ${header} is not offered by the AI gateway` };
    }
    return { model: header };
  }

  const ACTIONS = {
    '/api/profile-generator/v1/profile': 'profile-generator/generate-one-profile',
    '/api/profile-generator/v1/name-and-description': 'profile-generator/generate-one-name-and-description',
    '/api/v1/get-human-interpretation-from-osquery-sql': 'get-human-interpretation-from-osquery-sql',
  };

  function send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  function readJSON(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('request body too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          reject(Object.assign(new Error('request body is not JSON'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://internal');
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/models') {
        return send(res, 200, { models: await listModels(), default_model: settings.model, fast_model: settings.fastModel || settings.model });
      }
      const action = ACTIONS[url.pathname];
      if (req.method === 'POST' && action) {
        const body = await readJSON(req);
        const picked = await requestedModel(req);
        if (picked.error) {
          return send(res, 400, { error: 'invalidModel', reason: picked.error });
        }
        const startedAt = Date.now();
        const result = await runtime.runAction(action, body, { model: picked.model, req });
        settings.log.info(`${url.pathname} status=${result.status} model=${picked.model || settings.model} ms=${Date.now() - startedAt}`);
        return send(res, result.status, result.body);
      }
      return send(res, 404, { error: 'notFound' });
    } catch (err) {
      settings.log.error(`${req.method} ${url.pathname}: ${err && err.stack ? err.stack : err}`);
      return send(res, err.status || 502, { error: err.status ? err.message : 'gatewayUnavailable' });
    }
  });
}

if (require.main === module) {
  const settings = settingsFromEnv(process.env);
  const server = createServer(settings);
  server.requestTimeout = settings.callTimeoutMs * 3;
  const routerTimeout = process.env.AI_ROUTER_TIMEOUT_MS || '5000 (upstream)';
  server.listen(settings.port, () => settings.log.info(`AI generator listening on :${settings.port}, gateway ${settings.gatewayUrl}, model ${settings.model}, fast model ${settings.fastModel || settings.model}, Apple router timeout ${routerTimeout} ms`));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

module.exports = { createServer, settingsFromEnv };
