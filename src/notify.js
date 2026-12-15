'use strict';

const https = require('https');

const AT_USERNAME = process.env.AT_USERNAME || '';
const AT_API_KEY = process.env.AT_API_KEY || '';
const AT_SENDER = process.env.AT_SENDER || 'AGROTRADE';
const AT_ENDPOINT = process.env.AT_SMS_URL || 'https://api.africastalking.com/version1/messaging';

function send(phone, message, stateEntry) {
  const text = String(message || '').slice(0, 160);
  if (!phone) {
    console.log(`[notify] (no phone) ${text}`);
    return;
  }
  if (!AT_USERNAME || !AT_API_KEY) {
    console.log(`[notify] SMS to ${phone}: ${text}`);
    if (stateEntry) stateEntry.status = 'logged';
    return;
  }
  const body = JSON.stringify({
    username: AT_USERNAME,
    to: phone.startsWith('+') ? phone : `+${phone}`,
    message: text,
    ...(AT_SENDER ? { from: AT_SENDER } : {}),
  });
  const req = https.request(AT_ENDPOINT, {
    method: 'POST',
    headers: {
      apiKey: AT_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
  }, (res) => {
    let data = '';
    res.on('data', (c) => { data += c; });
    res.on('end', () => {
      if (stateEntry) stateEntry.status = res.statusCode >= 200 && res.statusCode < 300 ? 'sent' : `failed (${res.statusCode})`;
      if (res.statusCode >= 300) console.error(`[notify] SMS failed ${res.statusCode}: ${data.slice(0, 200)}`);
    });
  });
  req.on('error', (e) => {
    if (stateEntry) stateEntry.status = 'failed';
    console.error('[notify] SMS error:', e.message);
  });
  req.write(body);
  req.end();
}

module.exports = { send, configured: Boolean(AT_USERNAME && AT_API_KEY) };
