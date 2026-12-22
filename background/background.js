// Background service worker for Volux
// Manages volume states by domain and communication between popup and content scripts

const STORAGE_KEY = 'volux_saved_states';
const LICENSE_KEY = 'volux_license';
const MANAGED_DOMAINS_KEY = 'volux_managed_domains';
const TAB_OVERRIDES_KEY = 'volux_tab_overrides';
const FREE_DOMAIN_LIMIT = 2;

// Lemon Squeezy stops processing payments on 2027-03-31 and its license API
// can't be relied on to answer after that. From this moment on, licenses that
// were already activated are trusted locally and never re-checked against it.
const LEMON_SQUEEZY_RETIRED_AT = Date.UTC(2027, 3, 1); // 2027-04-01T00:00:00Z

// The only Lemon Squeezy statuses that mean "this purchase was taken back"
// (refund, chargeback, manual revoke). Anything else — errors, unknown
// shapes, outages — must never cost a paying customer their Pro license.
const REVOKED_LICENSE_STATUSES = new Set(['disabled', 'expired']);

// Lemon Squeezy's own answer for a key it has never issued (seen live,
// 2026-12-23; there is no license_key field despite the docs):
//   validate: HTTP 404 {"valid":false,"error":"license_key not found."}
//   activate: HTTP 404 {"activated":false,"error":"license_key not found."}
// Only this shape counts. A generic 404 page or error from a shut-down API
// lacks valid:false / activated:false and must not remove a real license.
function isUnknownLicenseKeyAnswer(data) {
  return (data?.valid === false || data?.activated === false) &&
    data.license_key == null &&
    typeof data.error === 'string' &&
    /license[_ ]key not found/i.test(data.error);
}

function isLemonSqueezyRetired(now = Date.now()) {
  return now >= LEMON_SQUEEZY_RETIRED_AT;
}

// In-memory cache of per-tab volume overrides (PRO feature).
// Shape: { [tabId]: { volume: 0-100, muted: boolean, domain: string } }
// Persisted to chrome.storage.session so it survives service-worker restarts
// but clears on browser close (tab IDs are invalid after that anyway).
let tabOverrides = {};

async function loadTabOverrides() {
  try {
    const result = await chrome.storage.session.get(TAB_OVERRIDES_KEY);
    tabOverrides = result[TAB_OVERRIDES_KEY] || {};
  } catch {
    tabOverrides = {};
  }
}

async function persistTabOverrides() {
  try {
    await chrome.storage.session.set({ [TAB_OVERRIDES_KEY]: tabOverrides });
  } catch {}
}

// Resolve once the override map has been hydrated from session storage.
// Message handlers and tab-event listeners await this to avoid a race on SW
// cold-start where they'd see an empty map and miss active overrides.
const tabOverridesReady = loadTabOverrides();

// SHA-256 hashes of developer/owner license keys that bypass API validation.
// The plaintext keys are never stored in the shipped source so they can't be
// lifted from the extension bundle. To rotate or add a key, hash it with
// SHA-256 (lowercase hex) and add the digest here.
const DEV_LICENSE_KEY_HASHES = [
  '6f00dbabaeaf7302a1104113cbf3e1addf5e33929db958aa83e5b316cc0054d0'
];

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function isDevLicenseKey(key) {
  try {
    const hash = await sha256Hex(key);
    return DEV_LICENSE_KEY_HASHES.includes(hash);
  } catch {
    return false;
  }
}

// Known audio/video domains to auto-add on Pro activation
const MEDIA_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'spotify.com',
  'netflix.com',
  'twitch.tv',
  'soundcloud.com',
  'vimeo.com',
  'dailymotion.com',
  'hulu.com',
  'disneyplus.com',
  'primevideo.com',
  'hbomax.com',
  'peacocktv.com',
  'pandora.com',
  'deezer.com',
  'tidal.com',
  'music.apple.com',
  'music.amazon.com',
  'facebook.com',
  'twitter.com',
  'x.com',
  'instagram.com',
  'tiktok.com',
  'reddit.com',
  'discord.com',
  'slack.com',
  'zoom.us',
  'meet.google.com',
  'teams.microsoft.com',
  'bandcamp.com',
  'mixcloud.com',
  'audiomack.com',
  'bilibili.com',
  'crunchyroll.com',
  'funimation.com',
  'plex.tv',
  'pluto.tv',
  'vudu.com',
  'podcasts.apple.com',
  'podcasts.google.com',
  'anchor.fm',
  'castbox.fm'
];

// Auto-add media domains from open tabs after Pro activation
async function autoAddMediaDomains() {
  // Available to Free and Pro. addManagedDomain enforces the free limit, so a
  // Free user's scan stops once their slots are full and reports limitReached
  // for the popup's upgrade prompt; Pro adds everything found.
  try {
    const tabs = await chrome.tabs.query({});
    const managedDomains = await getManagedDomains();
    // Audible tabs first: with only a couple of free slots, the site that is
    // playing right now is the one the user most likely wants.
    const audible = new Set();
    const media = new Set();

    for (const tab of tabs) {
      if (!tab.url) continue;

      try {
        const url = new URL(tab.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;

        const domain = url.hostname.replace(/^www\./, '');

        // Skip hosts already covered by a managed domain (m.youtube.com is
        // controlled by youtube.com) so a scan never burns a slot on a duplicate.
        if (managedDomains.some(d => domain === d || domain.endsWith('.' + d))) continue;

        if (tab.audible) {
          audible.add(domain);
        } else if (MEDIA_DOMAINS.some(md => domain === md || domain.endsWith('.' + md))) {
          media.add(domain);
        }
      } catch {
        // Invalid URL, skip
      }
    }

    const addedDomains = [];
    let limitReached = false;
    for (const domain of new Set([...audible, ...media])) {
      const result = await addManagedDomain(domain);
      if (result.success) {
        addedDomains.push(domain);
      } else if (result.error === 'FREE_LIMIT_REACHED') {
        limitReached = true;
        break;
      }
    }

    console.log('Auto-added media domains:', addedDomains);
    return { addedDomains, limitReached };
  } catch (error) {
    console.error('Failed to auto-add media domains:', error);
    return { addedDomains: [], limitReached: false };
  }
}

// License validation
//
// Two providers:
// - Dodo Payments (from 1.0.10): keys bought from the Dodo checkout, and old
//   Lemon Squeezy keys once they are imported into Dodo. Every activation is
//   one device ("instance"); the product allows DODO_DEVICE_LIMIT of them.
// - Lemon Squeezy (legacy): licenses activated before the move. Stored
//   licenses without a `provider` field are Lemon Squeezy ones.
//
// The Dodo license endpoints are public: no API key ever ships in the
// extension. Everything here runs on the user's machine, so it stops casual
// key sharing, not someone who edits the extension's code.
const DODO_LICENSE_API = 'https://live.dodopayments.com/licenses';
const DODO_DEVICE_LIMIT = 10;
// Dodo's license endpoints serve every merchant, so a key from any other
// Dodo product would activate too. Only keys for Volux Pro count.
const DODO_PRODUCT_IDS = new Set(['pdt_0NufSuG2Dgx4VotbAHe1F']);
const DODO_REVALIDATE_MS = 24 * 60 * 60 * 1000;          // re-check once a day
const DODO_OFFLINE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;  // Pro survives 14 days without an answer
const INSTALL_ID_KEY = 'volux_install_id';
const LICENSE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/;
const SUPPORT_EMAIL = 'support@devlifeeasy.com';
const NETWORK_ERROR_MESSAGE = 'Could not reach the license server. Check your internet connection and try again.';
const UNKNOWN_KEY_MESSAGE = `We couldn't find this license key. Check it against your purchase email, or email ${SUPPORT_EMAIL} and we will sort it out.`;

async function dodoPost(path, body) {
  const response = await fetch(`${DODO_LICENSE_API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null; // deactivate answers with an empty body
  }
  return { ok: response.ok, status: response.status, data };
}

// "Chrome on Windows (3f9a1c)": lets the customer tell their devices apart
// in the Dodo customer portal. The suffix is a random per-install id.
function describeBrowser() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  const browserName = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Android/.test(ua) ? 'Android'
    : /Linux/.test(ua) ? 'Linux'
    : 'unknown OS';
  return `${browserName} on ${os}`;
}

async function getDeviceName() {
  const stored = await chrome.storage.local.get(INSTALL_ID_KEY);
  let installId = stored[INSTALL_ID_KEY];
  if (!installId) {
    installId = crypto.randomUUID().replace(/-/g, '').slice(0, 6);
    await chrome.storage.local.set({ [INSTALL_ID_KEY]: installId });
  }
  return `${describeBrowser()} (${installId})`;
}

// A Dodo license is Pro while its last successful check is under 14 days old.
// A timestamp in the future (hand-edited storage) never counts.
function isWithinDodoGrace(license, now = Date.now()) {
  const last = Number(license.lastValidatedAt) || 0;
  return last > 0 && last <= now + 60 * 1000 && now - last < DODO_OFFLINE_GRACE_MS;
}

async function getLicenseStatus() {
  try {
    const result = await chrome.storage.local.get(LICENSE_KEY);
    const license = result[LICENSE_KEY];
    if (!license || !license.key || !license.activated) {
      return { isPro: false };
    }

    const provider = license.provider || 'lemonsqueezy';
    if (provider === 'dodo') {
      const now = Date.now();
      if (now - (Number(license.lastValidatedAt) || 0) >= DODO_REVALIDATE_MS) {
        validateStoredLicense(); // refresh in the background; don't block the caller
      }
      if (!isWithinDodoGrace(license, now)) {
        return { isPro: false, needsRecheck: true };
      }
    }

    return {
      isPro: true,
      licenseKey: license.key,
      activatedAt: license.activatedAt || null,
      provider,
      deviceName: license.deviceName || null,
      deviceLimit: provider === 'dodo' ? DODO_DEVICE_LIMIT : null
    };
  } catch {
    return { isPro: false };
  }
}

// Try the key on Dodo. Returns { handled: false } when Dodo has never heard
// of it, so the caller can fall back to Lemon Squeezy.
async function activateWithDodo(key) {
  const deviceName = await getDeviceName();
  // Dodo may store keys case-sensitively; options.js used to upper-case input.
  const variants = [...new Set([key, key.toLowerCase(), key.toUpperCase()])];

  for (const variant of variants) {
    let res;
    try {
      res = await dodoPost('activate', { license_key: variant, name: deviceName });
    } catch {
      return { handled: true, result: { success: false, error: NETWORK_ERROR_MESSAGE } };
    }

    if (res.status === 404) continue; // not this spelling / not a Dodo key

    if (res.ok && res.data && res.data.id) {
      const productId = res.data.product && res.data.product.product_id;
      if (!DODO_PRODUCT_IDS.has(productId)) {
        // Give the slot back on the other product's key, then refuse it.
        try {
          await dodoPost('deactivate', { license_key: variant, license_key_instance_id: res.data.id });
        } catch {
          // best effort
        }
        return {
          handled: true,
          result: { success: false, error: `This key is for a different product, not Volux Pro. Email ${SUPPORT_EMAIL} if you think this is a mistake.` }
        };
      }
      const now = Date.now();
      await chrome.storage.local.set({
        [LICENSE_KEY]: {
          key: variant,
          provider: 'dodo',
          productId,
          instanceId: res.data.id,
          deviceName,
          activated: true,
          activatedAt: now,
          lastValidatedAt: now
        }
      });
      const { addedDomains } = await autoAddMediaDomains();
      return { handled: true, result: { success: true, addedDomains } };
    }

    if (res.status === 422) {
      return {
        handled: true,
        result: {
          success: false,
          error: `This key could not be activated here. It may already be in use on ${DODO_DEVICE_LIMIT} devices: deactivate it on one you no longer use (Volux → Settings), or email ${SUPPORT_EMAIL}.`
        }
      };
    }

    if (res.status === 429 || res.status >= 500) {
      return { handled: true, result: { success: false, error: 'The license server is busy. Try again in a minute.' } };
    }

    return {
      handled: true,
      result: { success: false, error: `This license key can't be activated. Email ${SUPPORT_EMAIL} and we will sort it out.` }
    };
  }

  return { handled: false };
}

async function activateWithLemonSqueezy(upperKey) {
  try {
    const deviceName = await getDeviceName();
    const response = await fetch('https://api.lemonsqueezy.com/v1/licenses/activate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        license_key: upperKey,
        instance_name: deviceName
      })
    });

    const data = await response.json();

    if (data.activated || data.valid || (data.license_key && data.license_key.status === 'active')) {
      await chrome.storage.local.set({
        [LICENSE_KEY]: {
          key: upperKey,
          provider: 'lemonsqueezy',
          activated: true,
          activatedAt: Date.now(),
          instanceId: data.instance?.id || null,
          deviceName,
          customerEmail: data.meta?.customer_email || null
        }
      });
      const { addedDomains } = await autoAddMediaDomains();
      return { success: true, addedDomains };
    }

    if (isUnknownLicenseKeyAnswer(data)) {
      return { success: false, error: UNKNOWN_KEY_MESSAGE };
    }
    const errorMsg = data.error || data.message || 'Invalid or inactive license key';
    return { success: false, error: errorMsg };
  } catch (error) {
    console.error('License validation error:', error);
    return { success: false, error: NETWORK_ERROR_MESSAGE };
  }
}

async function activateLicense(licenseKey) {
  const trimmedKey = (licenseKey || '').trim();
  if (!LICENSE_KEY_PATTERN.test(trimmedKey)) {
    return { success: false, error: 'That doesn\'t look like a license key. Copy it from your purchase email and try again.' };
  }

  const upperKey = trimmedKey.toUpperCase();

  // Check if it's a developer/owner key (bypass API validation)
  if (await isDevLicenseKey(upperKey)) {
    try {
      await chrome.storage.local.set({
        [LICENSE_KEY]: {
          key: upperKey,
          activated: true,
          activatedAt: Date.now(),
          isDev: true
        }
      });
      // Auto-add media domains from open tabs
      const { addedDomains } = await autoAddMediaDomains();
      return { success: true, addedDomains };
    } catch (error) {
      return { success: false, error: 'Failed to save license' };
    }
  }

  const dodo = await activateWithDodo(trimmedKey);
  if (dodo.handled) return dodo.result;

  // Not a Dodo key: it may be a Lemon Squeezy key bought before the move.
  if (isLemonSqueezyRetired()) {
    return { success: false, error: UNKNOWN_KEY_MESSAGE };
  }
  return activateWithLemonSqueezy(upperKey);
}

async function deactivateLicense() {
  try {
    const result = await chrome.storage.local.get(LICENSE_KEY);
    const license = result[LICENSE_KEY];

    if (license && license.key && !(await isDevLicenseKey(license.key))) {
      if (license.provider === 'dodo' && license.instanceId) {
        // Free the device slot first; if that fails, keep Pro here so the
        // customer can retry instead of silently losing a slot.
        let res = null;
        try {
          res = await dodoPost('deactivate', {
            license_key: license.key,
            license_key_instance_id: license.instanceId
          });
        } catch {
          res = null;
        }
        if (!res || (!res.ok && res.status !== 404)) {
          return { success: false, error: NETWORK_ERROR_MESSAGE };
        }
      } else if (license.instanceId && !isLemonSqueezyRetired()) {
        try {
          await fetch('https://api.lemonsqueezy.com/v1/licenses/deactivate', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
            body: JSON.stringify({
              license_key: license.key,
              instance_id: license.instanceId
            })
          });
        } catch (apiError) {
          console.error('Failed to deactivate via API:', apiError);
          // Continue with local removal even if API call fails
        }
      }
    }

    await chrome.storage.local.remove(LICENSE_KEY);
    return { success: true };
  } catch {
    return { success: false };
  }
}

// Get count of domains with custom volume settings (not default 100% unmuted)
async function getControlledDomainsCount() {
  const managed = await getManagedDomains();
  return managed.length;
}

// Load managed domains list
async function getManagedDomains() {
  try {
    const result = await chrome.storage.local.get(MANAGED_DOMAINS_KEY);
    return result[MANAGED_DOMAINS_KEY] || [];
  } catch {
    return [];
  }
}

// Add a domain to managed list
async function addManagedDomain(domain) {
  const managed = await getManagedDomains();
  const license = await getLicenseStatus();

  // Check free limit
  if (!license.isPro && managed.length >= FREE_DOMAIN_LIMIT) {
    return { success: false, error: 'FREE_LIMIT_REACHED', limit: FREE_DOMAIN_LIMIT };
  }

  // Check if already exists
  if (managed.includes(domain)) {
    return { success: false, error: 'DOMAIN_EXISTS' };
  }

  managed.push(domain);
  await chrome.storage.local.set({ [MANAGED_DOMAINS_KEY]: managed });

  // Initialize volume state for this domain
  await saveStateForOrigin(`https://${domain}`, 100, false);

  return { success: true };
}

// Remove a domain from managed list
async function removeManagedDomain(domain) {
  let managed = await getManagedDomains();
  managed = managed.filter(d => d !== domain);
  await chrome.storage.local.set({ [MANAGED_DOMAINS_KEY]: managed });

  // Remove saved state
  const saved = await loadSavedStates();
  delete saved[`https://${domain}`];
  delete saved[`http://${domain}`];
  await chrome.storage.local.set({ [STORAGE_KEY]: saved });

  // Clear any per-tab overrides tied to this managed domain.
  let overridesChanged = false;
  for (const tabId of Object.keys(tabOverrides)) {
    if (tabOverrides[tabId].domain === domain) {
      delete tabOverrides[tabId];
      overridesChanged = true;
    }
  }
  if (overridesChanged) await persistTabOverrides();

  return { success: true };
}

// Track which tabs have audio detected
const tabsWithAudio = new Set();

// Get origin from URL
function getOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// Get domain (hostname) from URL for display
function getDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// Load saved states from storage
async function loadSavedStates() {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return result[STORAGE_KEY] || {};
  } catch {
    return {};
  }
}

// Save state for an origin
async function saveStateForOrigin(origin, volume, muted) {
  if (!origin) return;
  const saved = await loadSavedStates();
  saved[origin] = { volume, muted };
  await chrome.storage.local.set({ [STORAGE_KEY]: saved });
}

// Get saved state for an origin
async function getSavedStateForOrigin(origin) {
  if (!origin) return null;
  const saved = await loadSavedStates();
  return saved[origin] || null;
}

// Get all managed domains with their tabs grouped
async function getDomains() {
  const tabs = await chrome.tabs.query({});
  const savedStates = await loadSavedStates();
  const managedDomains = await getManagedDomains();
  const domainMap = new Map();

  // Initialize all managed domains
  for (const domain of managedDomains) {
    const origin = `https://${domain}`;
    const saved = savedStates[origin] || savedStates[`http://${domain}`] || { volume: 100, muted: false };
    domainMap.set(domain, {
      origin,
      domain,
      volume: saved.volume,
      muted: saved.muted,
      tabs: [],
      audible: false,
      favIconUrl: ''
    });
  }

  // Match open tabs to managed domains
  for (const tab of tabs) {
    const tabDomain = getDomain(tab.url);
    if (!tabDomain) continue;

    // Check if this tab's domain is managed
    const matchedDomain = managedDomains.find(d => tabDomain === d || tabDomain.endsWith('.' + d));

    if (matchedDomain && domainMap.has(matchedDomain)) {
      const domainEntry = domainMap.get(matchedDomain);
      const override = tabOverrides[tab.id] || null;
      domainEntry.tabs.push({
        id: tab.id,
        title: tab.title || 'Untitled',
        url: tab.url,
        favIconUrl: tab.favIconUrl || '',
        audible: tab.audible || false,
        hasAudio: tabsWithAudio.has(tab.id),
        hasOverride: !!override,
        volume: override?.volume ?? domainEntry.volume,
        muted: override?.muted ?? domainEntry.muted
      });

      if (tab.audible) {
        domainEntry.audible = true;
      }

      if (!domainEntry.favIconUrl && tab.favIconUrl) {
        domainEntry.favIconUrl = tab.favIconUrl;
      }
    }
  }

  return Array.from(domainMap.values());
}

// Check if a tab URL matches a managed domain
function tabMatchesDomain(tabUrl, managedDomain) {
  const tabDomain = getDomain(tabUrl);
  if (!tabDomain) return false;
  // Match exact domain or subdomain (e.g., www.youtube.com matches youtube.com)
  return tabDomain === managedDomain || tabDomain.endsWith('.' + managedDomain);
}

// Extract domain from origin (https://youtube.com -> youtube.com)
function getDomainFromOrigin(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}

// Set volume for all tabs of a domain.
// Tabs with their own per-tab override are skipped so the override persists.
async function setDomainVolume(origin, volume) {
  await saveStateForOrigin(origin, volume, false);

  const managedDomain = getDomainFromOrigin(origin);
  if (!managedDomain) return [];

  const tabs = await chrome.tabs.query({});
  const results = [];

  for (const tab of tabs) {
    if (tabMatchesDomain(tab.url, managedDomain)) {
      if (tabOverrides[tab.id]) {
        results.push({ tabId: tab.id, skipped: 'override' });
        continue;
      }
      try {
        await sendToTab(tab.id, {
          type: 'SET_VOLUME',
          volume: volume / 100
        });
        results.push({ tabId: tab.id, success: true });
      } catch (error) {
        results.push({ tabId: tab.id, success: false });
      }
    }
  }

  return results;
}

// Mute/unmute all tabs of a domain.
// Tabs with their own per-tab override are skipped so the override persists.
async function setDomainMuted(origin, muted) {
  const saved = await getSavedStateForOrigin(origin);
  const volume = saved?.volume ?? 100;
  await saveStateForOrigin(origin, volume, muted);

  const managedDomain = getDomainFromOrigin(origin);
  if (!managedDomain) return [];

  const tabs = await chrome.tabs.query({});
  const results = [];

  for (const tab of tabs) {
    if (tabMatchesDomain(tab.url, managedDomain)) {
      if (tabOverrides[tab.id]) {
        results.push({ tabId: tab.id, skipped: 'override' });
        continue;
      }
      try {
        await sendToTab(tab.id, {
          type: 'SET_MUTED',
          muted: muted
        });
        results.push({ tabId: tab.id, success: true });
      } catch (error) {
        results.push({ tabId: tab.id, success: false });
      }
    }
  }

  return results;
}

// Resolve the managed-domain entry (e.g. "youtube.com") that a tab URL belongs to.
// We key overrides by this rather than the raw hostname so a tab navigating
// between www./m./shopping. subdomains of the same managed site keeps its
// override instead of getting wiped on every URL change.
async function resolveManagedDomainForTab(tabUrl) {
  const tabDomain = getDomain(tabUrl);
  if (!tabDomain) return null;
  const managedDomains = await getManagedDomains();
  return managedDomains.find(d => tabDomain === d || tabDomain.endsWith('.' + d)) || null;
}

// Set volume for a single tab (creates/updates a per-tab override — PRO only).
async function setTabVolume(tabId, volume) {
  const license = await getLicenseStatus();
  if (!license.isPro) {
    return { success: false, error: 'PRO_REQUIRED' };
  }

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { success: false, error: 'TAB_NOT_FOUND' };

  const managedDomain = await resolveManagedDomainForTab(tab.url);
  if (!managedDomain) return { success: false, error: 'DOMAIN_NOT_MANAGED' };

  const existing = tabOverrides[tabId];
  const muted = existing?.muted ?? false;

  tabOverrides[tabId] = { volume, muted, domain: managedDomain };
  await persistTabOverrides();

  try {
    await sendToTab(tabId, {
      type: 'SET_VOLUME',
      volume: volume / 100
    });
    return { success: true, tabId };
  } catch {
    return { success: false, tabId };
  }
}

// Mute/unmute a single tab (creates/updates a per-tab override — PRO only).
async function setTabMuted(tabId, muted) {
  const license = await getLicenseStatus();
  if (!license.isPro) {
    return { success: false, error: 'PRO_REQUIRED' };
  }

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { success: false, error: 'TAB_NOT_FOUND' };

  const managedDomain = await resolveManagedDomainForTab(tab.url);
  if (!managedDomain) return { success: false, error: 'DOMAIN_NOT_MANAGED' };

  let volume;
  const existing = tabOverrides[tabId];
  if (existing) {
    volume = existing.volume;
  } else {
    // Seed the override with the domain's current default volume.
    const saved = await getSavedStateForOrigin(`https://${managedDomain}`);
    volume = saved?.volume ?? 100;
  }

  tabOverrides[tabId] = { volume, muted, domain: managedDomain };
  await persistTabOverrides();

  try {
    await sendToTab(tabId, {
      type: 'SET_MUTED',
      muted: muted
    });
    return { success: true, tabId };
  } catch {
    return { success: false, tabId };
  }
}

// Clear a tab's override — tab falls back to its domain's default state.
async function clearTabOverride(tabId) {
  if (!tabOverrides[tabId]) return { success: true };
  delete tabOverrides[tabId];
  await persistTabOverrides();

  // Re-apply the domain default so the tab reflects the fallback immediately.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { success: true };

  const domain = getDomain(tab.url);
  const managedDomains = await getManagedDomains();
  const matched = managedDomains.find(d => domain === d || domain.endsWith('.' + d));
  if (!matched) return { success: true };

  const saved = await getSavedStateForOrigin(`https://${matched}`);
  if (!saved) return { success: true };

  try {
    await sendToTab(tabId, { type: 'SET_VOLUME', volume: saved.volume / 100 });
    await sendToTab(tabId, { type: 'SET_MUTED', muted: saved.muted });
  } catch {}
  return { success: true };
}

// ── Content-script delivery ────────────────────────────────────────────────
// A tab can lose its content script without the page reloading: tabs that were
// already open when the extension was installed/updated/reloaded never get the
// manifest script, and the old instance is orphaned (its runtime is gone). A
// plain tabs.sendMessage then fails with "Receiving end does not exist" and the
// tab is uncontrollable until the user reloads it. Inject on demand and retry.
function isInjectableUrl(url) {
  return typeof url === 'string' && /^(https?|file):/.test(url);
}

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/content.js']
    });
    return true;
  } catch {
    // Restricted page (store, about:, PDF viewer…) — nothing we can do.
    return false;
  }
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (firstError) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !isInjectableUrl(tab.url) || tab.discarded) throw firstError;
    if (!(await injectContentScript(tabId))) throw firstError;
    // The fresh script pulls its own state via GET_TAB_STATE, but deliver the
    // message too so the caller gets a real response.
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

// Fresh installs start with YouTube so the list isn't empty. Only one site is
// added: the free plan has 2 slots, and the other stays open for whatever the
// user actually wants (one click via the popup's "Control this site" row).
// Runs on 'install' only, so existing users are never touched on update.
const DEFAULT_DOMAINS = ['youtube.com'];

async function addDefaultDomains() {
  try {
    const managed = await getManagedDomains();
    if (managed.length > 0) return;
    for (const domain of DEFAULT_DOMAINS) await addManagedDomain(domain);
    await chrome.storage.local.set({ volux_initialized: true });
  } catch (error) {
    console.error('Failed to add default domains:', error);
  }
}

// Re-arm every open tab after install/update so they're controllable without a
// manual reload. The new instance tells any orphaned old one to stand down.
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') await addDefaultDomains();
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(
    tabs
      .filter(tab => isInjectableUrl(tab.url) && !tab.discarded)
      .map(tab => injectContentScript(tab.id))
  );
});

// Listen for messages from popup and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handleAsync = async () => {
    await tabOverridesReady;
    switch (message.type) {
      case 'GET_DOMAINS':
        const domains = await getDomains();
        const license = await getLicenseStatus();
        const controlledCount = await getControlledDomainsCount();
        return {
          domains,
          license,
          controlledCount,
          freeLimit: FREE_DOMAIN_LIMIT
        };

      case 'SET_VOLUME':
        if (typeof message.tabId === 'number') {
          return await setTabVolume(message.tabId, message.volume);
        }
        return await setDomainVolume(message.origin, message.volume);

      case 'SET_MUTED':
        if (typeof message.tabId === 'number') {
          return await setTabMuted(message.tabId, message.muted);
        }
        return await setDomainMuted(message.origin, message.muted);

      case 'CLEAR_TAB_OVERRIDE':
        return await clearTabOverride(message.tabId);

      case 'AUDIO_DETECTED':
        if (sender.tab) {
          tabsWithAudio.add(sender.tab.id);
        }
        return true;

      case 'GET_TAB_STATE':
        if (sender.tab) {
          // Per-tab override takes precedence over the domain default.
          const override = tabOverrides[sender.tab.id];
          if (override) {
            return { volume: override.volume, muted: override.muted };
          }
          const tabDomain = getDomain(sender.tab.url);
          if (tabDomain) {
            const managedDomains = await getManagedDomains();
            const matchedDomain = managedDomains.find(d => tabDomain === d || tabDomain.endsWith('.' + d));
            if (matchedDomain) {
              const origin = `https://${matchedDomain}`;
              const saved = await getSavedStateForOrigin(origin);
              return saved || { volume: 100, muted: false };
            }
          }
          return { volume: 100, muted: false };
        }
        return null;

      case 'GET_LICENSE':
        return await getLicenseStatus();

      case 'ACTIVATE_LICENSE':
        return await activateLicense(message.licenseKey);

      case 'DEACTIVATE_LICENSE':
        return await deactivateLicense();

      case 'VALIDATE_LICENSE':
        // Triggered by popup to check if license is still valid
        return await validateStoredLicense();

      case 'ADD_DOMAIN':
        return await addManagedDomain(message.domain);

      case 'REMOVE_DOMAIN':
        return await removeManagedDomain(message.domain);

      case 'GET_MANAGED_DOMAINS':
        return await getManagedDomains();

      case 'GET_FREE_LIMIT':
        return FREE_DOMAIN_LIMIT;

      case 'SCAN_MEDIA_TABS':
        const scan = await autoAddMediaDomains();
        return { success: true, ...scan };

      default:
        return null;
    }
  };

  handleAsync().then(sendResponse);
  return true; // Keep message channel open for async response
});

// Clean up when tabs are closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabsWithAudio.delete(tabId);
  await tabOverridesReady;
  if (tabOverrides[tabId]) {
    delete tabOverrides[tabId];
    persistTabOverrides();
  }
});

// Apply saved state when navigating to a new URL.
// If the tab has a per-tab override and is still on the same domain, re-apply
// the override. If it has navigated to a different domain, drop the override
// (stale tab IDs shouldn't carry a user's youtube setting over to twitter).
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  const tabDomain = getDomain(changeInfo.url);
  if (!tabDomain) return;

  await tabOverridesReady;
  const override = tabOverrides[tabId];
  if (override) {
    const sameDomain = override.domain &&
      (tabDomain === override.domain || tabDomain.endsWith('.' + override.domain));
    if (sameDomain) {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'SET_VOLUME',
          volume: override.volume / 100
        });
        await chrome.tabs.sendMessage(tabId, {
          type: 'SET_MUTED',
          muted: override.muted
        });
      } catch {}
      return;
    }
    delete tabOverrides[tabId];
    await persistTabOverrides();
  }

  // Fall back to the domain default.
  const managedDomains = await getManagedDomains();
  const matchedDomain = managedDomains.find(d => tabDomain === d || tabDomain.endsWith('.' + d));

  if (matchedDomain) {
    const origin = `https://${matchedDomain}`;
    const saved = await getSavedStateForOrigin(origin);
    if (saved) {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'SET_VOLUME',
          volume: saved.volume / 100
        });
        await chrome.tabs.sendMessage(tabId, {
          type: 'SET_MUTED',
          muted: saved.muted
        });
      } catch {
        // Content script not ready yet, it will request state on load
      }
    }
  }
});

// Check a Dodo license against this device's activation. Only an explicit
// valid:false removes it (refund, revoked key, or this device deactivated
// from the customer portal). Anything else falls back to the offline grace.
async function validateDodoLicense(license, force) {
  const now = Date.now();
  const last = Number(license.lastValidatedAt) || 0;
  if (!force && last <= now && now - last < DODO_REVALIDATE_MS) {
    return { valid: true, reason: 'recently_validated' };
  }

  let res;
  try {
    res = await dodoPost('validate', {
      license_key: license.key,
      license_key_instance_id: license.instanceId
    });
  } catch {
    const valid = isWithinDodoGrace(license, now);
    return { valid, reason: valid ? 'offline_grace' : 'offline_grace_expired' };
  }

  if (res.ok && res.data && res.data.valid === true) {
    await chrome.storage.local.set({ [LICENSE_KEY]: { ...license, lastValidatedAt: now } });
    return { valid: true, reason: 'api_validated' };
  }

  if (res.ok && res.data && res.data.valid === false) {
    console.log('License no longer valid for this device, removing...');
    await chrome.storage.local.remove(LICENSE_KEY);
    return { valid: false, reason: 'license_invalid' };
  }

  const valid = isWithinDodoGrace(license, now);
  return { valid, reason: valid ? 'offline_grace' : 'offline_grace_expired', httpStatus: res.status };
}

// Validate the stored license (on startup, popup open, and daily for Dodo)
async function validateStoredLicense({ force = false } = {}) {
  try {
    const result = await chrome.storage.local.get(LICENSE_KEY);
    const license = result[LICENSE_KEY];

    if (!license || !license.key || !license.activated) {
      return { valid: false, reason: 'no_license' };
    }

    // Dev keys are recognised by their hash only: an `isDev` flag written into
    // storage by hand must not skip validation.
    if (await isDevLicenseKey(license.key)) {
      return { valid: true, reason: 'dev_key' };
    }

    if (license.provider === 'dodo') {
      return await validateDodoLicense(license, force);
    }

    // Lemon Squeezy is gone: keep activated licenses for good.
    if (isLemonSqueezyRetired()) {
      return { valid: true, reason: 'provider_retired' };
    }

    // Validate against LemonSqueezy API
    const response = await fetch('https://api.lemonsqueezy.com/v1/licenses/validate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        license_key: license.key
      })
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    // A key Lemon Squeezy never issued (typed or planted in storage by hand).
    if (isUnknownLicenseKeyAnswer(data)) {
      console.log('License key unknown to the provider, removing...');
      await chrome.storage.local.remove(LICENSE_KEY);
      return { valid: false, reason: 'license_not_found', httpStatus: response.status };
    }

    // Outages, other 4xx/5xx and shutdown pages say nothing about the purchase.
    if (!response.ok) {
      return { valid: true, reason: 'api_unavailable', httpStatus: response.status };
    }
    if (data === null) {
      return { valid: true, reason: 'api_unreadable' };
    }

    const status = data?.license_key?.status;
    if (REVOKED_LICENSE_STATUSES.has(status)) {
      console.log(`License ${status} by the provider (refund/revoke), removing...`);
      await chrome.storage.local.remove(LICENSE_KEY);
      return { valid: false, reason: 'license_revoked', status };
    }

    return { valid: true, reason: status === 'active' ? 'api_validated' : 'api_inconclusive', status };
  } catch (error) {
    // Don't remove license on network errors - user might be offline
    console.error('License validation check failed:', error);
    return { valid: true, reason: 'network_error_skipped' };
  }
}

// Run validation on startup
validateStoredLicense();

console.log('Volux background script loaded');
