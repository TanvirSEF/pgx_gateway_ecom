import geoip from 'geoip-lite';

export interface RuntimeMarketplaceStripeConfig {
  testSecretKey: string;
  testWebhookSecret: string;
  liveSecretKey: string;
  liveWebhookSecret: string;
}

export interface RuntimeCountryBlockingConfig {
  enabled: boolean;
  blockedCountries: string[];
  blockMessage: string;
}

export const DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE =
  'Your country is not approved to use Stripe for credit card payments. Please ask host for another payment method.';

export const DEFAULT_STRIPE_BLOCKED_COUNTRIES: readonly string[] = [
  'EC', 'CU', 'IR', 'KP', 'SY', 'RU', 'BY', 'AF', 'IQ', 'YE', 'LY', 'SD', 'SS', 'SO',
  'MM', 'ZW', 'CF', 'CD', 'CG', 'ER', 'ML', 'NE', 'BF', 'BI', 'TD', 'GN', 'GW', 'LR',
  'SL', 'VE', 'BO', 'PY', 'GT', 'HN', 'NI', 'SV', 'HT', 'GY', 'SR', 'BZ', 'JM', 'DO',
  'NG', 'GH', 'CM', 'CI', 'SN', 'TG', 'BJ', 'PK', 'BD', 'NP', 'LK', 'UZ', 'TM', 'TJ',
  'KG', 'KH', 'LA', 'MV',
];

let cachedStripeConfig: RuntimeMarketplaceStripeConfig | null = null;
let cachedCountryBlocking: RuntimeCountryBlockingConfig = {
  enabled: true,
  blockedCountries: [...DEFAULT_STRIPE_BLOCKED_COUNTRIES],
  blockMessage: DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
};
let cachedAt = 0;
const CACHE_TTL_MS = 60_000;

export function isMatchingStripeKey(key: string, mode?: 'test' | 'live'): boolean {
  if (!key) return false;
  if (mode === 'test') return /^(sk|rk)_test_/.test(key);
  if (mode === 'live') return /^(sk|rk)_live_/.test(key);
  return true;
}

export async function syncRuntimeMarketplaceConfig(
  gatewayBaseUrl: string,
  bridgeSecret: string,
  force = false,
): Promise<RuntimeMarketplaceStripeConfig | null> {
  const now = Date.now();
  if (!force && cachedStripeConfig && now - cachedAt < CACHE_TTL_MS) {
    return cachedStripeConfig;
  }

  const cleanBase = String(gatewayBaseUrl || '').trim().replace(/\/+$/, '');
  const cleanSecret = String(bridgeSecret || '').trim();
  if (!cleanBase || !cleanSecret) {
    return cachedStripeConfig;
  }

  try {
    const endpoint = `${cleanBase}/api/v1/webhooks/bridge-stripe-config/marketplace`;
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'x-gateway-bridge-secret': cleanSecret,
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return cachedStripeConfig;
    }

    const data = (await res.json()) as {
      success?: boolean;
      stripe?: Partial<RuntimeMarketplaceStripeConfig>;
      stripeCountryBlocking?: Partial<RuntimeCountryBlockingConfig>;
    };

    if (data?.success && data.stripe) {
      cachedStripeConfig = {
        testSecretKey: String(data.stripe.testSecretKey || '').trim(),
        testWebhookSecret: String(data.stripe.testWebhookSecret || '').trim(),
        liveSecretKey: String(data.stripe.liveSecretKey || '').trim(),
        liveWebhookSecret: String(data.stripe.liveWebhookSecret || '').trim(),
      };

      if (data.stripeCountryBlocking) {
        const list = Array.isArray(data.stripeCountryBlocking.blockedCountries)
          ? data.stripeCountryBlocking.blockedCountries
              .map((c) => String(c || '').trim().toUpperCase())
              .filter((c) => /^[A-Z]{2}$/.test(c))
          : [...DEFAULT_STRIPE_BLOCKED_COUNTRIES];
        cachedCountryBlocking = {
          enabled: data.stripeCountryBlocking.enabled !== false,
          blockedCountries: list,
          blockMessage:
            String(data.stripeCountryBlocking.blockMessage || '').trim() ||
            DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
        };
      }

      cachedAt = now;
    }
  } catch {
    // Preserve last known cache if gateway temporarily unreachable
  }

  return cachedStripeConfig;
}

export function getCachedRuntimeWebhookSecrets(): string[] {
  if (!cachedStripeConfig) return [];
  return Array.from(
    new Set(
      [cachedStripeConfig.liveWebhookSecret, cachedStripeConfig.testWebhookSecret].filter(Boolean),
    ),
  );
}

function isPrivateIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.') || ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}

export function resolveRequestCountry(
  headers: Record<string, string | string[] | undefined>,
  fallbackIp?: string,
): string | undefined {
  const headerKeys = [
    'cf-ipcountry',
    'x-vercel-ip-country',
    'cloudfront-viewer-country',
    'x-country-code',
    'x-geo-country',
  ];
  for (const k of headerKeys) {
    const raw = headers[k];
    const code = (Array.isArray(raw) ? raw[0] : raw || '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') {
      return code;
    }
  }

  const candidateIps: string[] = [];
  for (const hKey of ['cf-connecting-ip', 'true-client-ip', 'x-forwarded-for', 'x-real-ip']) {
    const rawVal = headers[hKey];
    const strVal = Array.isArray(rawVal) ? rawVal.join(',') : rawVal || '';
    for (const part of strVal.split(',')) {
      const cleaned = part.trim().replace(/^::ffff:/i, '');
      if (cleaned) candidateIps.push(cleaned);
    }
  }
  if (fallbackIp) {
    const cleaned = String(fallbackIp).trim().replace(/^::ffff:/i, '');
    if (cleaned) candidateIps.push(cleaned);
  }

  const cleanIp = candidateIps.find((ip) => !isPrivateIp(ip));
  if (!cleanIp) return undefined;

  try {
    const hit = geoip.lookup(cleanIp);
    const code = hit?.country ? String(hit.country).trim().toUpperCase() : '';
    if (/^[A-Z]{2}$/.test(code)) return code;
  } catch {
    // Non-fatal GeoIP lookup error
  }
  return undefined;
}

export async function evaluateRelayCountryBlock(
  headers: Record<string, string | string[] | undefined>,
  fallbackIp: string | undefined,
  gatewayBaseUrl: string,
  bridgeSecret: string,
): Promise<{ allowed: true; country?: string } | { allowed: false; country: string; message: string }> {
  await syncRuntimeMarketplaceConfig(gatewayBaseUrl, bridgeSecret, false);
  const cfg = cachedCountryBlocking;
  if (!cfg.enabled || cfg.blockedCountries.length === 0) {
    return { allowed: true };
  }

  const country = resolveRequestCountry(headers, fallbackIp);
  if (!country) return { allowed: true };

  if (cfg.blockedCountries.includes(country)) {
    return {
      allowed: false,
      country,
      message: cfg.blockMessage || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
    };
  }

  return { allowed: true, country };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderCountryBlockedHtml(message: string, countryCode: string): string {
  const safeMsg = escapeHtml(message || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE);
  const safeCode = escapeHtml(countryCode);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Payment Method Unavailable</title>
  <style>
    body {
      background-color: #0c0728;
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      max-width: 460px;
      width: 100%;
      background: #130b3b;
      border: 1px solid rgba(248, 113, 113, 0.45);
      border-radius: 20px;
      padding: 28px 24px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #fca5a5;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(248, 113, 113, 0.35);
      border-radius: 999px;
      padding: 4px 12px;
      margin-bottom: 14px;
    }
    h1 { font-size: 18px; font-weight: 800; margin: 0 0 10px; color: #ffffff; }
    p { font-size: 14px; line-height: 1.55; color: #cbd5e1; margin: 0 0 20px; }
    button {
      background: #1e1b4b;
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 10px;
      padding: 10px 18px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #312e81; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">Region Restricted (${safeCode})</div>
    <h1>Card Checkout Unavailable</h1>
    <p>${safeMsg}</p>
    <button type="button" onclick="window.history.back()">Return to Store</button>
  </div>
</body>
</html>`;
}
