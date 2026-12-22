// License regression tests.
//   node tests/license-validation.test.mjs                 # both builds
//   node tests/license-validation.test.mjs <file> <api>    # one build
// Loads the real background script in a VM with stubbed extension APIs and
// fetch, then exercises validateStoredLicense() / activateLicense() /
// deactivateLicense() / getLicenseStatus().
//
// Guards:
// - 2026-11: ANY non-"active" Lemon Squeezy answer (e.g. a JSON error once it
//   shuts down on 2027-03-31) wiped every customer's Pro.
// - 2026-12: that fix let a key LS never issued (e.g. planted in storage via
//   DevTools) keep Pro forever.
// - 1.0.10: Dodo Payments licenses are bound to one device each, re-checked
//   daily, kept through 14 days of outage, and removed on valid:false.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const targets = process.argv.length > 3
  ? [[process.argv[2], process.argv[3]]]
  : [[join(ROOT, 'background/background.js'), 'chrome'],
     [join(ROOT, 'background/background-firefox.js'), 'browser']];
const LS_LICENSE = { key: '458E7F71-5DB3-4915-88D0-7DBEB060CA80', activated: true, activatedAt: 1 };
const DAY = 24 * 60 * 60 * 1000;
const VOLUX_PRODUCT = 'pdt_0NufSuG2Dgx4VotbAHe1F';
let failures = 0;

// Any property chain resolves to a no-op function returning a resolved promise.
const anyApi = () => new Proxy(function () {}, {
  get: (_t, p) => (p === 'then' ? undefined : anyApi()),
  apply: () => Promise.resolve({}),
});

let src, apiName;

function makeContext({ fetchImpl, now }) {
  const store = {};
  const fetchCalls = [];
  const storageLocal = {
    get: async (k) => (typeof k === 'string' ? { [k]: store[k] } : { ...store }),
    set: async (o) => Object.assign(store, structuredClone(o)),
    remove: async (k) => { delete store[k]; },
  };
  const ext = new Proxy({}, {
    get: (_t, p) => p === 'storage'
      ? { local: storageLocal, session: { get: async () => ({}), set: async () => {} } }
      : anyApi(),
  });
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  }
  const ctx = {
    console: { log() {}, error() {} }, setTimeout, clearTimeout, URL, TextEncoder,
    crypto: globalThis.crypto, Set, Map, Promise, JSON, Object, Array, Math, Number,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' },
    Date: FakeDate,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
      return fetchImpl(url, opts);
    },
  };
  ctx[apiName] = ext;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, store, fetchCalls };
}

const res = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => { if (body === undefined) throw new SyntaxError('Unexpected end of JSON input'); return body; },
});
const json = (status, body) => async () => res(status, body);
const html = (status) => async () => ({ ok: status < 300, status, json: async () => { throw new SyntaxError('Unexpected token <'); } });
const offline = async () => { throw new TypeError('Failed to fetch'); };
// Route by provider: { dodo: (path, body) => res, ls: (path, body) => res }
const route = ({ dodo = () => res(404, { code: 'NOT_FOUND' }), ls = () => res(500, {}) }) => async (url, opts) => {
  const body = opts?.body ? JSON.parse(opts.body) : null;
  if (url.startsWith('https://live.dodopayments.com/licenses/')) return dodo(url.split('/').pop(), body);
  if (url.startsWith('https://api.lemonsqueezy.com/')) return ls(url.split('/').pop(), body);
  throw new Error(`unexpected fetch ${url}`);
};

const BEFORE = Date.UTC(2026, 10, 17);
const AFTER = Date.UTC(2027, 3, 2);
const dodoLicense = (lastValidatedAt) => ({
  key: 'b3c1f2d4-1111-4222-8333-944455556666', provider: 'dodo', instanceId: 'lki_device1',
  deviceName: 'Chrome on Windows (abc123)', activated: true, activatedAt: BEFORE - 30 * DAY, lastValidatedAt,
});

const lsCalls = (calls) => calls.filter(c => c.url.includes('lemonsqueezy'));
const dodoCalls = (calls, path) => calls.filter(c => c.url === `https://live.dodopayments.com/licenses/${path}`);

// expect: (store, result, fetchCalls, ctx) => true | string (failure reason)
async function check(name, { fetchImpl, now = BEFORE, license = LS_LICENSE, run = 'validate', input, expectKept, expectFetch, expect }) {
  const { ctx, store, fetchCalls } = makeContext({ fetchImpl: json(500, {}), now });
  await new Promise(r => setTimeout(r, 20));           // let the load-time validate settle
  for (const k of Object.keys(store)) delete store[k];
  if (license) store.volux_license = structuredClone(license);
  fetchCalls.length = 0;
  ctx.fetch = async (url, opts) => {
    fetchCalls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
    return fetchImpl(url, opts);
  };
  vm.runInContext('fetch = globalThis.fetch', ctx);
  const result = run === 'validate' ? await ctx.validateStoredLicense()
    : run === 'activate' ? await ctx.activateLicense(input ?? license.key)
    : run === 'deactivate' ? await ctx.deactivateLicense()
    : await ctx.getLicenseStatus();
  const kept = !!store.volux_license;
  const fetched = fetchCalls.length > 0;
  const reasons = [];
  if (expectKept !== undefined && kept !== expectKept) reasons.push(`kept=${kept}`);
  if (expectFetch !== undefined && fetched !== expectFetch) reasons.push(`fetched=${fetched}`);
  if (expect) {
    const out = expect(store, result, fetchCalls, ctx);
    if (out !== true) reasons.push(out || 'expect() failed');
  }
  if (reasons.length) failures++;
  console.log(`${reasons.length ? 'FAIL' : 'PASS'} ${name}${reasons.length ? ` [${reasons.join('; ')}]` : ''} -> ${JSON.stringify(result)}`);
}

for (const [file, api] of targets) {
  src = readFileSync(file, 'utf8'); apiName = api;
  console.log(`== ${file}`);

  // ---- Lemon Squeezy (legacy licenses, stored without `provider`) ----
  await check('LS: active license stays Pro', { fetchImpl: json(200, { valid: true, license_key: { status: 'active' } }), expectKept: true });
  await check('LS: refunded (disabled) is removed', { fetchImpl: json(200, { valid: false, license_key: { status: 'disabled' } }), expectKept: false });
  await check('LS: expired is removed', { fetchImpl: json(200, { valid: false, license_key: { status: 'expired' } }), expectKept: false });
  await check('LS: JSON error 404 (shutdown-style) keeps Pro', { fetchImpl: json(404, { error: 'Not found' }), expectKept: true });
  await check('LS: JSON error with HTTP 200 and no status keeps Pro', { fetchImpl: json(200, { error: 'license_key not found' }), expectKept: true });
  await check('LS: HTML 503 page keeps Pro', { fetchImpl: html(503), expectKept: true });
  await check('LS: network failure keeps Pro', { fetchImpl: offline, expectKept: true });
  await check('LS: unknown status "inactive" keeps Pro', { fetchImpl: json(200, { valid: false, license_key: { status: 'inactive' } }), expectKept: true });
  const NOT_FOUND = { valid: false, error: 'license_key not found.', license_key: null, instance: null, meta: null };
  await check('LS: key never issued (404 not found) is removed', { fetchImpl: json(404, NOT_FOUND), expectKept: false });
  // Exact live answers captured 2026-12-23 (no license_key field at all).
  await check('LS: live not-found answer is removed', { fetchImpl: json(404, { valid: false, error: 'license_key not found.' }), expectKept: false });
  await check('LS: not-found shape with HTTP 400 is removed', { fetchImpl: json(400, NOT_FOUND), expectKept: false });
  await check('LS: 404 "not found" without valid:false keeps Pro', { fetchImpl: json(404, { valid: true, error: 'license_key not found.', license_key: null }), expectKept: true });
  await check('LS: after 2027-04-01 not-found answer is never fetched, keeps Pro', { fetchImpl: json(404, NOT_FOUND), now: AFTER, expectKept: true, expectFetch: false });
  await check('LS: after 2027-04-01 no LS call, keeps Pro', { fetchImpl: json(200, { license_key: { status: 'disabled' } }), now: AFTER, expectKept: true, expectFetch: false });
  await check('planted isDev flag on a non-dev key is still validated', {
    license: { ...LS_LICENSE, isDev: true }, fetchImpl: json(404, NOT_FOUND), expectKept: false, expectFetch: true,
  });

  // ---- Activation ----
  // Stale spec (1.0.10): after the LS cutoff activation now calls Dodo (imported
  // keys live there), but must still never call Lemon Squeezy.
  await check('activate after 2027-04-01: tries Dodo, never LS', {
    license: null, input: LS_LICENSE.key, run: 'activate', now: AFTER, fetchImpl: route({}),
    expect: (s, r, calls) => (lsCalls(calls).length === 0 && dodoCalls(calls, 'activate').length > 0 && !r.success && !s.volux_license) || 'called LS or stored a license',
  });
  await check('activate: Dodo key is stored with its device instance', {
    license: null, input: 'b3c1f2d4-1111-4222-8333-944455556666', run: 'activate',
    fetchImpl: route({ dodo: (p, b) => (p === 'activate' ? res(201, { id: 'lki_new', name: b.name, product: { product_id: VOLUX_PRODUCT } }) : res(500, {})) }),
    expect: (s, r, calls) => {
      const l = s.volux_license;
      const body = dodoCalls(calls, 'activate')[0]?.body;
      if (!r.success || !l) return 'not activated';
      if (l.provider !== 'dodo' || l.instanceId !== 'lki_new' || l.lastValidatedAt !== BEFORE) return `bad stored license ${JSON.stringify(l)}`;
      if (!/^Chrome on Windows \([0-9a-f]{6}\)$/.test(body?.name)) return `device name ${body?.name}`;
      if (body.license_key !== 'b3c1f2d4-1111-4222-8333-944455556666') return 'key case changed';
      return lsCalls(calls).length === 0 || 'called LS for a Dodo key';
    },
  });
  await check('activate: Dodo key typed in upper case is retried in lower case', {
    license: null, input: 'B3C1F2D4-1111-4222-8333-944455556666', run: 'activate',
    fetchImpl: route({ dodo: (p, b) => (b.license_key === 'b3c1f2d4-1111-4222-8333-944455556666' ? res(201, { id: 'lki_lc', product: { product_id: VOLUX_PRODUCT } }) : res(404, { code: 'NOT_FOUND' })) }),
    expect: (s, r) => (r.success && s.volux_license?.key === 'b3c1f2d4-1111-4222-8333-944455556666') || 'lower-case variant not used',
  });
  for (const [label, product] of [['another merchant\'s product', { product_id: 'pdt_someone_else' }], ['no product', undefined]]) {
    await check(`activate: key for ${label} is refused and its slot given back`, {
      license: null, input: 'b3c1f2d4-1111-4222-8333-944455556666', run: 'activate',
      fetchImpl: route({ dodo: (p) => (p === 'activate' ? res(201, { id: 'lki_other', product }) : res(200, undefined)) }),
      expect: (s, r, calls) => {
        if (r.success || s.volux_license) return 'activated a foreign key';
        if (!/different product/.test(r.error)) return `error was ${r.error}`;
        return dodoCalls(calls, 'deactivate')[0]?.body?.license_key_instance_id === 'lki_other' || 'slot not given back';
      },
    });
  }
  await check('activate: device limit (422) is explained, nothing stored', {
    license: null, input: 'b3c1f2d4-1111-4222-8333-944455556666', run: 'activate',
    fetchImpl: route({ dodo: () => res(422, { code: 'UNPROCESSABLE', message: 'limit' }) }),
    expect: (s, r, calls) => (!r.success && /10 devices/.test(r.error) && !s.volux_license && lsCalls(calls).length === 0) || 'wrong 422 handling',
  });
  await check('activate: Dodo unreachable gives a network error, no LS fallback', {
    license: null, input: 'b3c1f2d4-1111-4222-8333-944455556666', run: 'activate', fetchImpl: offline,
    expect: (s, r, calls) => (!r.success && /internet connection/.test(r.error) && !s.volux_license && lsCalls(calls).length === 0) || 'wrong offline handling',
  });
  await check('activate before cutoff: unknown to Dodo falls back to Lemon Squeezy', {
    license: null, input: LS_LICENSE.key, run: 'activate',
    fetchImpl: route({ ls: (p, b) => res(200, { activated: true, instance: { id: 'ls_inst' }, meta: {} }) }),
    expect: (s, r, calls) => {
      const l = s.volux_license;
      if (!r.success || !l) return 'not activated';
      if (l.provider !== 'lemonsqueezy' || l.instanceId !== 'ls_inst') return `bad stored license ${JSON.stringify(l)}`;
      const name = lsCalls(calls)[0]?.body?.instance_name;
      return /^Chrome on Windows \(/.test(name) || `LS instance_name ${name}`;
    },
  });

  await check('activate: key unknown to both Dodo and LS gets a plain-language error', {
    license: null, input: '00000000-0000-4000-8000-000000000000', run: 'activate',
    fetchImpl: route({ ls: () => res(404, { activated: false, error: 'license_key not found.' }) }),
    expect: (s, r) => (!r.success && /couldn't find this license key/.test(r.error) && !s.volux_license) || `error was ${r.error}`,
  });

  // ---- Dodo validation ----
  await check('Dodo: checked today -> no network call, stays Pro', {
    license: dodoLicense(BEFORE - 2 * 60 * 60 * 1000), fetchImpl: offline, expectKept: true, expectFetch: false,
    expect: (s, r) => r.valid || 'not valid',
  });
  await check('Dodo: daily check sends key and device instance, refreshes timestamp', {
    license: dodoLicense(BEFORE - 2 * DAY), fetchImpl: route({ dodo: () => res(200, { valid: true }) }),
    expect: (s, r, calls) => {
      const body = dodoCalls(calls, 'validate')[0]?.body;
      if (body?.license_key_instance_id !== 'lki_device1') return 'instance id not sent';
      return (r.valid && s.volux_license?.lastValidatedAt === BEFORE) || 'timestamp not refreshed';
    },
  });
  await check('Dodo: valid:false (refund / device removed) removes the license', {
    license: dodoLicense(BEFORE - 2 * DAY), fetchImpl: route({ dodo: () => res(200, { valid: false }) }), expectKept: false,
  });
  await check('Dodo: offline within 14 days keeps Pro', {
    license: dodoLicense(BEFORE - 5 * DAY), fetchImpl: offline, expectKept: true,
    expect: (s, r) => (r.valid && r.reason === 'offline_grace') || 'grace not applied',
  });
  await check('Dodo: HTTP 500 within 14 days keeps Pro', {
    license: dodoLicense(BEFORE - 5 * DAY), fetchImpl: route({ dodo: () => res(500, {}) }), expectKept: true,
    expect: (s, r) => r.valid || 'not valid',
  });
  await check('Dodo: offline past 14 days -> not Pro, license kept for when it is back online', {
    license: dodoLicense(BEFORE - 20 * DAY), fetchImpl: offline, expectKept: true,
    expect: (s, r) => (!r.valid && r.reason === 'offline_grace_expired') || 'grace not expired',
  });
  await check('Dodo status: past 14 days without a check is not Pro', {
    license: dodoLicense(BEFORE - 20 * DAY), run: 'status', fetchImpl: offline,
    expect: (s, r) => r.isPro === false || 'still Pro',
  });
  await check('Dodo status: recent check is Pro and reports the device', {
    license: dodoLicense(BEFORE - 60 * 1000), run: 'status', fetchImpl: offline,
    expect: (s, r) => (r.isPro && r.provider === 'dodo' && r.deviceLimit === 10 && !!r.deviceName) || 'wrong status',
  });
  await check('Dodo: future lastValidatedAt (hand-edited) is re-checked, not trusted', {
    license: dodoLicense(BEFORE + 365 * DAY), fetchImpl: route({ dodo: () => res(200, { valid: false }) }), expectKept: false, expectFetch: true,
  });
  await check('Dodo status: future lastValidatedAt is not Pro', {
    license: dodoLicense(BEFORE + 365 * DAY), run: 'status', fetchImpl: offline,
    expect: (s, r) => r.isPro === false || 'still Pro',
  });

  // ---- Deactivation ----
  await check('deactivate: Dodo frees this device slot, then removes', {
    license: dodoLicense(BEFORE), run: 'deactivate', fetchImpl: route({ dodo: () => res(200, undefined) }), expectKept: false,
    expect: (s, r, calls) => {
      const body = dodoCalls(calls, 'deactivate')[0]?.body;
      return (r.success && body?.license_key_instance_id === 'lki_device1') || 'slot not freed';
    },
  });
  await check('deactivate: Dodo unreachable keeps Pro so the customer can retry', {
    license: dodoLicense(BEFORE), run: 'deactivate', fetchImpl: offline, expectKept: true,
    expect: (s, r) => (!r.success && !!r.error) || 'reported success',
  });
}

console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
