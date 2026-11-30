// VK ID establishes account ownership; this is not a fresh SIM verification.
const ISSUERS = new Set(['https://id.vk.ru', 'https://id.vk.com']);
const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function string(value, pattern, max = 2048) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && pattern.test(value);
}

async function request(fetchImpl, url, body) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([(async () => {
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body),
      });
      if (!response.ok || !response.body) throw new Error('response');
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_RESPONSE_BYTES) { controller.abort(); throw new Error('size'); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.error) throw new Error('payload');
      return data;
    })(), timeout]);
  } catch {
    fail('VK_PROVIDER_ERROR');
  } finally { clearTimeout(timer); }
}

export function createVkProvider(config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const enabled = config.enabled === true;
  let redirectUri;
  const origin = config.issuer ?? 'https://id.vk.ru';
  const clientId = String(config.clientId ?? '');
  if (enabled) {
    try {
      const url = new URL(config.redirectUri);
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new Error();
      redirectUri = url.toString();
    } catch { fail('VK_CONFIG_INVALID'); }
    if (!ISSUERS.has(origin)) fail('VK_CONFIG_INVALID');
    if (!string(clientId, /^\d+$/, 32) || typeof fetchImpl !== 'function') fail('VK_CONFIG_INVALID');
  }
  function requireEnabled() { if (!enabled) fail('VK_PROVIDER_DISABLED'); }
  return {
    begin({ state, codeChallenge } = {}) {
      requireEnabled();
      if (!string(state, /^[A-Za-z0-9_-]+$/, 256) || !string(codeChallenge, /^[A-Za-z0-9_-]{43}$/, 43)) fail('VK_INPUT_INVALID');
      const url = new URL('/authorize', origin);
      url.search = new URLSearchParams({ client_id: clientId, app_id: clientId, redirect_uri: redirectUri,
        response_type: 'code', scope: 'phone', state, code_challenge: codeChallenge, code_challenge_method: 's256' }).toString();
      return { url: url.toString() };
    },
    async complete({ code, deviceId, codeVerifier, state } = {}) {
      requireEnabled();
      if (!string(code, /^[\x21-\x7e]+$/) || !string(deviceId, /^[\x21-\x7e]+$/) ||
          !string(codeVerifier, /^[A-Za-z0-9._~-]{43,128}$/, 128) || !string(state, /^[A-Za-z0-9_-]+$/, 256)) fail('VK_INPUT_INVALID');
      const auth = new URL('/oauth2/auth', origin);
      auth.search = new URLSearchParams({ grant_type: 'authorization_code', redirect_uri: redirectUri, client_id: clientId,
        code_verifier: codeVerifier, state, device_id: deviceId }).toString();
      const token = await request(fetchImpl, auth, { code });
      const tokenUser = typeof token.user_id === 'number' && Number.isSafeInteger(token.user_id) && token.user_id > 0 ? String(token.user_id) : null;
      if (token.state !== state || !tokenUser || !string(token.access_token, /^[\x21-\x7e]+$/, 8192) ||
          typeof token.scope !== 'string' || !token.scope.split(/\s+/).includes('phone')) fail('VK_PROVIDER_ERROR');
      const userInfo = new URL('/oauth2/user_info', origin);
      userInfo.search = new URLSearchParams({ client_id: clientId }).toString();
      const info = await request(fetchImpl, userInfo, { access_token: token.access_token });
      const user = info.user;
      if (!user || typeof user !== 'object' || typeof user.user_id !== 'string' || user.user_id !== tokenUser ||
          typeof user.phone !== 'string' || !/^\+?[0-9 ()-]+$/.test(user.phone)) fail('VK_PROVIDER_ERROR');
      const digits = user.phone.replace(/\D/g, '');
      if (!/^[1-9][0-9]{9,14}$/.test(digits)) fail('VK_PROVIDER_ERROR');
      return { phone: user.phone, subject: tokenUser };
    },
  };
}
