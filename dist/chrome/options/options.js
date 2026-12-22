// Volux Options Page
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

document.addEventListener('DOMContentLoaded', init);

async function init() {
  showVersion();
  await loadLicenseStatus();
  await loadStats();
  setupEventListeners();
}

function showVersion() {
  // Read from the manifest so the badge never drifts from the real version.
  const badge = document.getElementById('versionBadge');
  if (badge) {
    badge.textContent = 'v' + browserAPI.runtime.getManifest().version;
  }
}

function setupEventListeners() {
  document.getElementById('activateBtn').addEventListener('click', activateLicense);
  document.getElementById('deactivateBtn').addEventListener('click', deactivateLicense);
  document.getElementById('resetBtn').addEventListener('click', resetSettings);
  document.getElementById('scanTabsBtn').addEventListener('click', scanMediaTabs);

  // Format license key as user types
  document.getElementById('licenseInput').addEventListener('input', formatLicenseKey);

  // Email support - click anywhere to copy email
  const emailSupport = document.getElementById('emailSupport');
  if (emailSupport) {
    emailSupport.addEventListener('click', async () => {
      const email = 'support@devlifeeasy.com';
      const copyBtn = document.getElementById('copyEmailBtn');
      try {
        await navigator.clipboard.writeText(email);
        copyBtn.textContent = '✓';
        emailSupport.classList.add('copied');

        setTimeout(() => {
          copyBtn.textContent = '📋';
          emailSupport.classList.remove('copied');
        }, 2000);
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    });
  }
}

function formatLicenseKey(e) {
  // Strip spaces and stray characters from a pasted key, but keep its case:
  // Dodo Payments keys may be case-sensitive. Do NOT re-chunk into 5-5-5-5
  // groups — that mangled real UUID keys and produced "license_key not found".
  e.target.value = e.target.value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100);
}

let freeLimit = 2;

async function loadLicenseStatus() {
  // Get free limit from background
  freeLimit = await browserAPI.runtime.sendMessage({ type: 'GET_FREE_LIMIT' }) || 2;

  const response = await browserAPI.runtime.sendMessage({ type: 'GET_LICENSE' });
  updateLicenseUI(response);
}

function updateLicenseUI(license) {
  const statusBadge = document.getElementById('statusBadge');
  const statusDesc = document.getElementById('statusDesc');
  const licenseForm = document.getElementById('licenseForm');
  const licenseInfo = document.getElementById('licenseInfo');
  const domainLimit = document.getElementById('domainLimit');
  const scanTabsBtn = document.getElementById('scanTabsBtn');

  if (license && license.isPro) {
    // Show scan tabs button for Pro users
    scanTabsBtn.classList.remove('hidden');
    // Pro user
    statusBadge.className = 'status-badge pro';
    statusBadge.innerHTML = '<span class="status-icon">✓</span><span class="status-text">Pro License</span>';
    statusDesc.textContent = 'You have unlimited domain control.';

    licenseForm.classList.add('hidden');
    licenseInfo.classList.remove('hidden');

    // Show license key (masked)
    if (license.licenseKey) {
      const key = license.licenseKey;
      const masked = key.length > 12
        ? key.substring(0, 8) + '-••••-••••-' + key.substring(key.length - 4)
        : key;
      document.getElementById('licenseKey').textContent = masked;
    }

    // Show activated date
    if (license.activatedAt) {
      const date = new Date(license.activatedAt);
      document.getElementById('activatedDate').textContent = date.toLocaleDateString();
    }

    // Which device this activation belongs to, as listed in the customer portal
    const deviceRow = document.getElementById('deviceRow');
    if (license.deviceName) {
      document.getElementById('deviceName').textContent = license.deviceName;
      deviceRow.classList.remove('hidden');
    } else {
      deviceRow.classList.add('hidden');
    }
    document.getElementById('deviceNote').textContent = license.deviceLimit
      ? `Your key works on up to ${license.deviceLimit} devices. Moving to a new computer? Deactivate here first to free the slot.`
      : 'Moving to a new computer? Deactivate here first to free the slot.';

    domainLimit.textContent = '∞';
  } else {
    // Free user
    statusBadge.className = 'status-badge free';
    statusBadge.innerHTML = '<span class="status-icon">○</span><span class="status-text">Free Plan</span>';
    statusDesc.textContent = `Limited to ${freeLimit} domains. Upgrade to Pro for unlimited access.`;

    licenseForm.classList.remove('hidden');
    licenseInfo.classList.add('hidden');
    domainLimit.textContent = freeLimit;
    // Hide scan tabs button for free users
    scanTabsBtn.classList.add('hidden');
  }
}

async function loadStats() {
  const response = await browserAPI.runtime.sendMessage({ type: 'GET_DOMAINS' });
  document.getElementById('domainCount').textContent = response.controlledCount || 0;
}

async function activateLicense() {
  const input = document.getElementById('licenseInput');
  const message = document.getElementById('message');
  const key = input.value.trim();

  if (!key) {
    message.textContent = 'Please enter a license key';
    message.className = 'message error';
    return;
  }

  const result = await browserAPI.runtime.sendMessage({
    type: 'ACTIVATE_LICENSE',
    licenseKey: key
  });

  if (result.success) {
    message.textContent = 'License activated successfully!';
    message.className = 'message success';
    input.value = '';
    setTimeout(() => {
      loadLicenseStatus();
      message.textContent = '';
    }, 1500);
  } else {
    message.textContent = result.error || 'Invalid license key';
    message.className = 'message error';
  }
}

async function deactivateLicense() {
  if (!confirm('Deactivate Pro on this device? You can activate it again later with the same key.')) {
    return;
  }

  const message = document.getElementById('deactivateMessage');
  const result = await browserAPI.runtime.sendMessage({ type: 'DEACTIVATE_LICENSE' });
  if (result && result.success) {
    message.textContent = '';
    message.className = 'message';
    loadLicenseStatus();
  } else {
    message.textContent = (result && result.error) || 'Could not deactivate. Try again.';
    message.className = 'message error';
  }
}

async function resetSettings() {
  if (!confirm('This will reset all volume settings for all websites. Continue?')) {
    return;
  }

  await browserAPI.storage.local.remove('volux_saved_states');
  loadStats();
  alert('All volume settings have been reset.');
}

async function scanMediaTabs() {
  const scanBtn = document.getElementById('scanTabsBtn');
  const scanResult = document.getElementById('scanResult');

  // Show scanning state
  scanBtn.classList.add('scanning');
  scanBtn.innerHTML = '<span class="btn-icon">⏳</span> Scanning...';
  scanResult.textContent = '';
  scanResult.className = 'scan-result';

  try {
    const result = await browserAPI.runtime.sendMessage({ type: 'SCAN_MEDIA_TABS' });

    if (result.addedDomains && result.addedDomains.length > 0) {
      scanResult.textContent = `Added ${result.addedDomains.length} media domain${result.addedDomains.length > 1 ? 's' : ''}: ${result.addedDomains.join(', ')}`;
      scanResult.className = 'scan-result success';
      // Refresh stats
      loadStats();
    } else {
      scanResult.textContent = 'No new media domains found in open tabs.';
      scanResult.className = 'scan-result';
    }
  } catch (err) {
    scanResult.textContent = 'Failed to scan tabs.';
    scanResult.className = 'scan-result error';
  }

  // Reset button
  scanBtn.classList.remove('scanning');
  scanBtn.innerHTML = '<span class="btn-icon">🔍</span> Scan Open Tabs for Media Sites';

  // Clear result after 5 seconds
  setTimeout(() => {
    scanResult.textContent = '';
  }, 5000);
}

