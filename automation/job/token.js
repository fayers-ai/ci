const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const API = 'https://api.github.com';
const RETRY_DELAYS_MS = [1000, 3000];
const EXPIRY_MARGIN_MS = 5 * 60_000;

/** The path of the `rel="next"` page of a `Link` header, or undefined on the last page. */
const nextPath = (link) => {
  const url = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  return url?.slice(API.length);
};

/** Parses JSON with each `id` past 2^53, such as a webhook delivery id, kept as a string, since a number would round it. */
const parseExact = (text) => JSON.parse(text.replace(/(?<!\\)"id":\s*(\d{16,})/g, '"id":"$1"'));

const fail = async (method, path, res) => {
  if (res.error) throw res.error;
  const { message } = await res.json().catch(() => ({}));
  throw new Error(`${method} ${path.split('?')[0]} ${res.status}: ${message ?? ''}`);
};

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

const appJwt = (appId, privateKey, nowMs) => {
  const iat = Math.floor(nowMs / 1000) - 60;
  const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iat, exp: iat + 600, iss: appId })}`;
  return `${unsigned}.${crypto.sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
};

/** A scope names the repos of a token, so a client can ask for a new one when its token expires. */
const repoScope = (fullName) => `repo:${fullName}`;
const ownerScope = (fullName) => `owner:${fullName}`;

/** The token of a `repoScope` or `ownerScope`. */
const tokenOfScope = (source, scope) => {
  const [kind, fullName] = scope.split(':');
  return kind === 'owner' ? source.forOwner(fullName) : source.forRepo(fullName);
};

const createTokenSource = ({ appId, privateKey, fetch = globalThis.fetch, now = Date.now, marginMs = EXPIRY_MARGIN_MS, delay = wait }) => {
  const installations = new Map();
  const tokens = new Map();

  const send = (method, path, body) =>
    fetch(`${API}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${appJwt(appId, privateKey, now())}`, 'content-type': 'application/json', 'user-agent': 'fayers-ai-bot', 'x-github-api-version': '2022-11-28' },
      body: body && JSON.stringify(body),
    }).catch((error) => ({ error }));

  const call = async (method, path, body, { withLink = false } = {}) => {
    for (let attempt = 0; ; attempt += 1) {
      const res = await send(method, path, body);
      if (res.ok) return withLink ? { data: parseExact(await res.text()), next: nextPath(res.headers?.get('link')) } : res.json();
      if (attempt >= RETRY_DELAYS_MS.length || !(res.error || res.status >= 500)) return fail(method, path, res);
      await delay(RETRY_DELAYS_MS[attempt]);
    }
  };

  const ownerOf = (fullName) => fullName.split('/')[0].toLowerCase();

  const mint = async (fullName, body) => {
    const owner = ownerOf(fullName);
    if (!installations.has(owner)) installations.set(owner, (await call('GET', `/repos/${fullName}/installation`)).id);
    const { token, expires_at } = await call('POST', `/app/installations/${installations.get(owner)}/access_tokens`, body);
    return { token, expiresAt: Date.parse(expires_at) };
  };

  const cached = (key, fullName, body) => {
    const entry = tokens.get(key);
    if (entry?.pending) return entry.pending;
    if (entry && entry.expiresAt - marginMs > now()) return Promise.resolve(entry.token);
    const pending = mint(fullName, body).then(
      (minted) => {
        tokens.set(key, minted);
        return minted.token;
      },
      (error) => {
        tokens.delete(key);
        throw error;
      },
    );
    tokens.set(key, { pending });
    return pending;
  };

  return {
    /** A token for this repo alone. */
    forRepo: (fullName) => cached(fullName.toLowerCase(), fullName, { repositories: [fullName.split('/')[1]] }),
    /** A token for every repo of the installation of this repo's owner. */
    forOwner: (fullName) => cached(ownerOf(fullName), fullName),
    /** A GET as the App itself, with the path of the next page when the result has one. */
    appGet: (path) => call('GET', path, undefined, { withLink: true }),
  };
};

module.exports = { createTokenSource, repoScope, ownerScope, tokenOfScope };
