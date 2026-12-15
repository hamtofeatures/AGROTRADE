'use strict';

const DEFAULT_COUNTRY = 'UG';

const COUNTRIES = [
  { code: 'UG', name: 'Uganda',        flag: '🇺🇬', dial: '256', currency: 'UGX', symbol: 'UGX', fxUgx: 1,     box: [-1.5, 4.25, 29.5, 35.05],   tz: ['Africa/Kampala'] },
  { code: 'KE', name: 'Kenya',         flag: '🇰🇪', dial: '254', currency: 'KES', symbol: 'KSh', fxUgx: 28,   box: [-4.75, 5.55, 33.9, 41.95],  tz: ['Africa/Nairobi'] },
  { code: 'TZ', name: 'Tanzania',      flag: '🇹🇿', dial: '255', currency: 'TZS', symbol: 'TSh', fxUgx: 1.25, box: [-11.75, -0.95, 29.3, 40.45], tz: ['Africa/Dar_es_Salaam'] },
  { code: 'RW', name: 'Rwanda',        flag: '🇷🇼', dial: '250', currency: 'RWF', symbol: 'FRw', fxUgx: 2.2,  box: [-2.85, -1.0, 28.85, 30.95], tz: ['Africa/Kigali'] },
  { code: 'BI', name: 'Burundi',       flag: '🇧🇮', dial: '257', currency: 'BIF', symbol: 'FBu', fxUgx: 1.05, box: [-4.5, -2.3, 28.95, 30.9],   tz: ['Africa/Bujumbura'] },
  { code: 'SS', name: 'South Sudan',   flag: '🇸🇸', dial: '211', currency: 'SSP', symbol: 'SSP', fxUgx: 2.4,  box: [3.45, 12.25, 23.4, 36.05],  tz: ['Africa/Juba'] },
  { code: 'CD', name: 'DR Congo',      flag: '🇨🇩', dial: '243', currency: 'CDF', symbol: 'FC',  fxUgx: 1.1,  box: [-13.5, 5.4, 12.1, 31.35],   tz: ['Africa/Kinshasa', 'Africa/Lubumbashi'] },
  { code: 'NG', name: 'Nigeria',       flag: '🇳🇬', dial: '234', currency: 'NGN', symbol: '₦',   fxUgx: 2.2,  box: [4.25, 13.9, 2.65, 14.7],    tz: ['Africa/Lagos'] },
  { code: 'GH', name: 'Ghana',         flag: '🇬🇭', dial: '233', currency: 'GHS', symbol: 'GH₵', fxUgx: 250,  box: [4.5, 11.2, -3.3, 1.25],     tz: ['Africa/Accra'] },
  { code: 'ZA', name: 'South Africa',  flag: '🇿🇦', dial: '27',  currency: 'ZAR', symbol: 'R',   fxUgx: 170,  box: [-35.0, -22.1, 16.4, 32.95], tz: ['Africa/Johannesburg'] },
  { code: 'US', name: 'United States', flag: '🇺🇸', dial: '1',   currency: 'USD', symbol: '$',   fxUgx: 3700, box: [24.5, 49.5, -125.0, -66.9], tz: ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'] },
  { code: 'GB', name: 'United Kingdom',flag: '🇬🇧', dial: '44',  currency: 'GBP', symbol: '£',   fxUgx: 4700, box: [49.9, 60.9, -8.2, 1.8],     tz: ['Europe/London'] },
  { code: 'DE', name: 'Germany',       flag: '🇩🇪', dial: '49',  currency: 'EUR', symbol: '€',   fxUgx: 4000, box: [47.25, 55.1, 5.85, 15.05],  tz: ['Europe/Berlin'] },
  { code: 'FR', name: 'France',        flag: '🇫🇷', dial: '33',  currency: 'EUR', symbol: '€',   fxUgx: 4000, box: [41.3, 51.15, -5.15, 9.6],   tz: ['Europe/Paris'] },
  { code: 'IT', name: 'Italy',         flag: '🇮🇹', dial: '39',  currency: 'EUR', symbol: '€',   fxUgx: 4000, box: [36.6, 47.1, 6.6, 18.55],    tz: ['Europe/Rome'] },
  { code: 'ES', name: 'Spain',         flag: '🇪🇸', dial: '34',  currency: 'EUR', symbol: '€',   fxUgx: 4000, box: [27.6, 43.8, -18.2, 4.35],   tz: ['Europe/Madrid'] },
];

const BY_CODE = Object.fromEntries(COUNTRIES.map((c) => [c.code, c]));

function getCountry(code) {
  return BY_CODE[code] || null;
}

function detectByCoords(lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  for (const c of COUNTRIES) {
    const [minLat, maxLat, minLon, maxLon] = c.box;
    if (la >= minLat && la <= maxLat && lo >= minLon && lo <= maxLon) return c;
  }
  return null;
}

function detectByTimezone(tz) {
  if (!tz) return null;
  for (const c of COUNTRIES) if (c.tz.includes(tz)) return c;
  return null;
}

function resolveLocation(selectedCode, { lat, lon, tz } = {}) {
  const selected = getCountry(selectedCode);
  if (!selected) return null;
  const gps = detectByCoords(lat, lon);
  const zone = gps ? null : detectByTimezone(tz);
  const detected = gps || zone || null;
  if (!detected) return { status: 'unknown', source: 'none', detected: null, selected };
  if (detected.code === selected.code) {
    return { status: 'verified', source: gps ? 'gps' : 'timezone', detected: detected.code, selected };
  }
  return { status: 'mismatch', source: gps ? 'gps' : 'timezone', detected: detected.code, selected };
}

function toUgx(amount, code) {
  const c = getCountry(code);
  return amount * (c ? c.fxUgx : 1);
}

function fromUgx(amountUgx, code) {
  const c = getCountry(code);
  return amountUgx / (c ? c.fxUgx : 1);
}

function isValidPhone(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '');
  const digits = cleaned.replace(/^\+/, '');
  if (digits.length < 9 || digits.length > 14) return false;
  return COUNTRIES.some((c) => digits.startsWith(c.dial));
}

function publicCountries() {
  return COUNTRIES.map(({ code, name, flag, dial, currency, symbol, fxUgx }) => ({ code, name, flag, dial, currency, symbol, fxUgx }));
}

function tzMap() {
  const m = {};
  for (const c of COUNTRIES) for (const z of c.tz) m[z] = c.code;
  return m;
}

module.exports = { COUNTRIES, BY_CODE, DEFAULT_COUNTRY, getCountry, resolveLocation, detectByCoords, detectByTimezone, toUgx, fromUgx, isValidPhone, publicCountries, tzMap };
