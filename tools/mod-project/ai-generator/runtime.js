'use strict';

// Runs the fleetdm.com website's own AI helpers and actions (copied from the same Fleet release) outside Sails.
// Sails builds helpers with the `machine` runtime, so this does the same, and replaces only the pieces that
// reach outside: the HTTP call to the Anthropic API (sent to the LLM gateway instead), the profile generator's
// registration and monthly limits (a self-hosted generator has neither), and organics' uuid helper.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const machine = require('machine');
const lodash = require('@sailshq/lodash');

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const requestContext = new AsyncLocalStorage();
// Sails' default: an `async function` that returns its result, rather than calling exits.success().
const SNIFFING = 'analogOrClassical';

// Upstream picks Sonnet- or Opus-class models for routing and generation, and Haiku-class ones for short
// lookups, names and policy text, some of which must answer within a few seconds.
function isStrongModel(upstreamModel) {
  return /sonnet|opus|fable/i.test(String(upstreamModel || ''));
}

function gatewayModelFor(upstreamModel, settings, requested) {
  if (isStrongModel(upstreamModel)) {
    return requested || settings.model;
  }
  return settings.fastModel || requested || settings.model;
}

// Anthropic-only request fields that other providers reject or misread through the gateway's translation.
function toGatewayBody(data, model) {
  const body = lodash.cloneDeep(data);
  body.model = model;
  if (!/^claude-/.test(model)) {
    delete body.thinking;
    delete body.output_config;
    if (Array.isArray(body.system)) {
      body.system = body.system.map((block) => lodash.omit(block, 'cache_control'));
    }
  }
  return body;
}

function makeGatewayPost(settings, fetchImpl) {
  return {
    friendlyName: 'POST to the LLM gateway',
    description: 'Stands in for sails-hook-organics\' http.post, for the one URL the AI helpers call.',
    args: ['url', 'data', 'headers'],
    inputs: {
      url: { type: 'string', required: true },
      data: { type: 'ref' },
      headers: { type: 'ref' },
    },
    exits: {
      success: { outputType: 'ref' },
      non200Response: { outputType: 'ref' },
    },
    fn: async function ({ url, data, headers }) {
      if (url !== ANTHROPIC_MESSAGES_URL) {
        throw new Error(`The AI generator only calls the LLM gateway, not ${url}.`);
      }
      const ctx = requestContext.getStore() || {};
      const model = gatewayModelFor(data && data.model, settings, ctx.model);
      const outHeaders = { 'content-type': 'application/json', 'anthropic-version': (headers && headers['anthropic-version']) || '2023-06-01' };
      if (/^claude-/.test(model) && headers && headers['anthropic-beta']) {
        outHeaders['anthropic-beta'] = headers['anthropic-beta'];
      }
      if (settings.apiKey) {
        outHeaders.authorization = 'Bearer ' + settings.apiKey;
      }
      const startedAt = Date.now();
      const res = await fetchImpl(settings.gatewayUrl + '/v1/messages', {
        method: 'POST',
        headers: outHeaders,
        body: JSON.stringify(toGatewayBody(data, model)),
        signal: AbortSignal.timeout(settings.callTimeoutMs),
      });
      const text = await res.text();
      settings.log.info(`gateway model=${model} upstream=${data && data.model} status=${res.status} ms=${Date.now() - startedAt}`);
      if (!res.ok) {
        throw { non200Response: { statusCode: res.status, body: text.slice(0, 2000) } };
      }
      return JSON.parse(text);
    },
  };
}

const OVERRIDES = {
  'http.post': null, // filled in per runtime
  'strings.uuid': {
    friendlyName: 'UUID',
    exits: { success: { outputType: 'string' } },
    fn: async function () { return crypto.randomUUID(); },
  },
  // No registrations and no monthly limits: Fleet reaches this service only over an internal network.
  'profileGenerator.authenticateFleetServer': {
    friendlyName: 'Authenticate Fleet server',
    inputs: { req: { type: 'ref' }, fleetLicenseKey: { type: 'string' } },
    exits: { success: { outputType: 'ref' }, couldNotAuthenticate: {} },
    fn: async function () { return { licenseSubject: 'self-hosted' }; },
  },
  'profileGenerator.countOneRequest': {
    friendlyName: 'Count one request',
    inputs: { registrationId: { type: 'ref' }, requestType: { type: 'string' } },
    exits: { success: { outputType: 'ref' }, limitReached: {} },
    fn: async function () { throw new Error('A self-hosted generator has no registrations to count.'); },
  },
  'profileGenerator.giveBackOneRequest': {
    friendlyName: 'Give back one request',
    inputs: { registrationId: { type: 'ref' }, requestType: { type: 'string' }, usageMonth: { type: 'ref' } },
    exits: { success: { outputType: 'ref' } },
    fn: async function () { throw new Error('A self-hosted generator has no registrations to give back to.'); },
  },
};

function buildHelper(def, identity) {
  if (!def.identity) {
    def.identity = identity;
  }
  return machine.buildWithCustomUsage({ def, arginStyle: 'serial', execStyle: 'natural', implementationSniffingTactic: SNIFFING });
}

function lazy(obj, key, make) {
  let value;
  Object.defineProperty(obj, key, { enumerable: true, configurable: true, get: () => (value = value || make()) });
}

// sails.helpers, with each helper required the first time it is used, so helpers the generator never calls
// (and their npm dependencies) are never loaded.
function helpersTree(helpersDir, overrides) {
  function node(dir) {
    const tree = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        lazy(tree, lodash.camelCase(entry.name), () => node(path.join(dir, entry.name)));
      } else if (entry.name.endsWith('.js')) {
        const identity = entry.name.slice(0, -3);
        lazy(tree, machine.getMethodName(identity), () => buildHelper(require(path.join(dir, entry.name)), identity));
      }
    }
    return tree;
  }
  const root = node(helpersDir);
  for (const [fullKey, def] of Object.entries(overrides)) {
    const chunks = fullKey.split('.');
    let parent = root;
    for (const chunk of chunks.slice(0, -1)) {
      if (!parent[chunk]) {
        parent[chunk] = {};
      }
      parent = parent[chunk];
    }
    const key = chunks[chunks.length - 1];
    lazy(parent, key, () => buildHelper(Object.assign({}, def), lodash.kebabCase(key)));
  }
  return root;
}

const RESPONSE_TYPE_STATUS = { badRequest: 400, unauthorized: 401, forbidden: 403, notFound: 404 };

function createRuntime(settings, fetchImpl = fetch) {
  const websiteDir = path.resolve(settings.websiteDir);
  const overrides = Object.assign({}, OVERRIDES, { 'http.post': makeGatewayPost(settings, fetchImpl) });
  const log = settings.log;

  // The helpers read these globals, as they do inside Sails.
  global._ = lodash;
  global.sails = {
    config: {
      appPath: websiteDir,
      // Only checked for presence; the gateway call never sends it.
      custom: { anthropicSecret: 'unused-llm-gateway', profileGeneratorMonthlyProfileLimit: 0, profileGeneratorMonthlyNameAndDescriptionLimit: 0 },
    },
    log: Object.assign((...args) => log.info(...args), { info: log.info, warn: log.warn, error: log.error, debug: log.debug, verbose: log.debug, silly: log.debug }),
    helpers: helpersTree(path.join(websiteDir, 'api', 'helpers'), overrides),
  };

  const actions = new Map();
  function action(relPath) {
    if (!actions.has(relPath)) {
      const def = require(path.join(websiteDir, 'api', 'controllers', relPath + '.js'));
      actions.set(relPath, { def, callable: machine.buildWithCustomUsage({ def: Object.assign({ identity: path.basename(relPath) }, def), arginStyle: 'named', execStyle: 'deferred', implementationSniffingTactic: SNIFFING }) });
    }
    return actions.get(relPath);
  }

  // Runs one website action and returns {status, body}, the way Sails would answer the request.
  async function runAction(relPath, inputs, { model, req } = {}) {
    const { def, callable } = action(relPath);
    const known = lodash.pick(inputs || {}, Object.keys(def.inputs || {}));
    try {
      const body = await withModel(model, () => callable.with(known).meta({ req: req || {} }));
      return { status: 200, body: body === undefined ? {} : body };
    } catch (err) {
      if (err && err.exit && def.exits && def.exits[err.exit]) {
        const exitDef = def.exits[err.exit];
        return { status: exitDef.statusCode || RESPONSE_TYPE_STATUS[exitDef.responseType] || 500, body: err.raw === undefined ? {} : err.raw };
      }
      if (err && err.code === 'E_INVALID_ARGINS') {
        return { status: 400, body: { error: 'invalidInput', reason: err.message.split('\n')[0] } };
      }
      log.error(`${relPath} failed: ${err && err.stack ? err.stack : err}`);
      return { status: 500, body: { error: 'generationFailed' } };
    }
  }

  return { runAction };
}

// Runs fn with `model` as the gateway model for this request's strong-model calls. Helpers return lazy
// Deferreds that start when awaited, so this starts them inside the context instead of after it.
function withModel(model, fn) {
  return requestContext.run({ model }, () => {
    const result = fn();
    return result && typeof result.then === 'function' ? result.then((value) => value) : result;
  });
}

module.exports = { createRuntime, withModel, gatewayModelFor, toGatewayBody, isStrongModel };
