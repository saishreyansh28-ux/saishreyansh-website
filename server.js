const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = __dirname;

function loadLocalEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const allowed = new Set(['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_BRANCH', 'GITHUB_FEEDBACK_FILE', 'HOST', 'PORT']);
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (!match || !allowed.has(match[1]) || process.env[match[1]]) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

loadLocalEnv();

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8000);
const REPOSITORY = process.env.GITHUB_REPOSITORY || 'saishreyansh28-ux/saishreyansh-website';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const FEEDBACK_FILE = process.env.GITHUB_FEEDBACK_FILE || 'feedback.md';
const MAX_BODY = 5_000;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 3;
const FEEDBACK_CACHE_MS = 1_000;
const requestsByAddress = new Map();
let commitQueue = Promise.resolve();
let feedbackCache = { entries: [], expiresAt: 0 };
let feedbackFetch = null;

const [REPO_OWNER, REPO_NAME] = REPOSITORY.split('/');
if (!REPO_OWNER || !REPO_NAME || REPOSITORY.split('/').length !== 2) {
  throw new Error('GITHUB_REPOSITORY must have the form owner/repository.');
}
if (FEEDBACK_FILE.startsWith('/') || FEEDBACK_FILE.split('/').includes('..')) {
  throw new Error('GITHUB_FEEDBACK_FILE must be a relative path inside the repository.');
}

const apiUrl = `https://api.github.com/repos/${encodeURIComponent(REPO_OWNER)}/${encodeURIComponent(REPO_NAME)}/contents/${FEEDBACK_FILE.split('/').map(encodeURIComponent).join('/')}`;
const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(REPO_OWNER)}/${encodeURIComponent(REPO_NAME)}/${encodeURIComponent(BRANCH)}/${FEEDBACK_FILE.split('/').map(encodeURIComponent).join('/')}`;
const publicFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/script.js': ['script.js', 'text/javascript; charset=utf-8'],
  '/favicon.png': ['favicon.png', 'image/png'],
};

const initialFeedback = `# Public guestbook entries\n\nNew notes submitted through the site are committed here and shown publicly. Please do not post private details.\n\n<!-- guestbook-entries:start -->\n<!-- guestbook-entries:end -->\n`;

function githubHeaders() {
  return {
    Authorization: `Bearer ${getGitHubToken()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

function getGitHubToken() {
  const directToken = process.env.GITHUB_TOKEN?.trim();
  if (directToken) return directToken;
  const tokenFile = process.env.GITHUB_TOKEN_FILE;
  if (!tokenFile) return '';
  try { return fs.readFileSync(tokenFile, 'utf8').trim(); }
  catch { return ''; }
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body, 'utf8') > MAX_BODY) {
        reject(new Error('That note is too large.'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error('Please send a valid note.')); }
    });
    request.on('error', reject);
  });
}

function rateLimited(address) {
  const now = Date.now();
  const recent = (requestsByAddress.get(address) || []).filter((time) => now - time < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    requestsByAddress.set(address, recent);
    return true;
  }
  recent.push(now);
  requestsByAddress.set(address, recent);
  return false;
}

function parseFeedback(markdown) {
  const entries = [];
  const section = markdown.split('<!-- guestbook-entries:start -->')[1]?.split('<!-- guestbook-entries:end -->')[0] || '';
  const entryPattern = /^### (.+) — (\d{4}-\d{2}-\d{2})\r?\n\r?\n((?:> ?.*(?:\r?\n|$))+)/gm;
  const unescapeMarkdown = (text) => text.replace(/\\([\\`*_{}\[\]()#+.!|>~-])/g, '$1');

  for (const match of section.matchAll(entryPattern)) {
    const message = match[3].trimEnd().split(/\r?\n/).map((line) => unescapeMarkdown(line.replace(/^> ?/, ''))).join('\n');
    entries.push({
      name: unescapeMarkdown(match[1]),
      message,
      createdAt: `${match[2]}T00:00:00.000Z`,
    });
  }
  return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
}

async function fetchPublicFeedback() {
  if (Date.now() < feedbackCache.expiresAt) return feedbackCache.entries;
  if (feedbackFetch) return feedbackFetch;

  feedbackFetch = (async () => {
    const response = await fetch(`${apiUrl}?ref=${encodeURIComponent(BRANCH)}&cache=${Date.now()}`, {
      headers: githubHeaders(),
      cache: 'no-store',
    });
    if (response.status === 404) {
      feedbackCache = { entries: [], expiresAt: Date.now() + FEEDBACK_CACHE_MS };
      return [];
    }
    if (!response.ok) throw new Error('Could not load the guestbook from GitHub.');
    const file = await response.json();
    if (file.encoding !== 'base64' || typeof file.content !== 'string') {
      throw new Error('GitHub returned an unsupported feedback file format.');
    }
    const entries = parseFeedback(Buffer.from(file.content, 'base64').toString('utf8'));
    feedbackCache = { entries, expiresAt: Date.now() + FEEDBACK_CACHE_MS };
    return entries;
  })();

  try { return await feedbackFetch; }
  finally { feedbackFetch = null; }
}

async function getRemoteFeedbackFile() {
  const response = await fetch(`${apiUrl}?ref=${encodeURIComponent(BRANCH)}`, {
    headers: githubHeaders(),
    cache: 'no-store',
  });
  if (response.status === 404) return { content: initialFeedback, sha: undefined };
  if (!response.ok) throw new Error(`GitHub could not read ${FEEDBACK_FILE} (${response.status}).`);
  const file = await response.json();
  if (file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new Error('GitHub returned an unsupported feedback file format.');
  }
  return { content: Buffer.from(file.content, 'base64').toString('utf8'), sha: file.sha };
}

function escapeMarkdown(text) {
  const special = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '-', '.', '!', '|', '>']);
  return [...text].map((character) => special.has(character) ? `\\${character}` : character).join('');
}

function appendEntry(markdown, entry) {
  const date = new Date(entry.createdAt).toISOString().slice(0, 10);
  const message = entry.message.split(/\r?\n/).map((line) => `> ${escapeMarkdown(line)}`).join('\n');
  const block = `### ${escapeMarkdown(entry.name)} — ${date}\n\n${message}\n\n`;
  const endMarker = '<!-- guestbook-entries:end -->';
  if (!markdown.includes(endMarker)) markdown = `${markdown.trimEnd()}\n\n${endMarker}\n`;
  return markdown.replace(endMarker, `${block}${endMarker}`);
}

async function writeEntryToGitHub(entry) {
  if (!getGitHubToken()) throw new Error('GitHub is not connected yet. Add a repo-scoped token on the server.');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await getRemoteFeedbackFile();
    const content = appendEntry(current.content, entry);
    const payload = {
      message: 'Add guestbook entry',
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: BRANCH,
      ...(current.sha ? { sha: current.sha } : {}),
    };
    const response = await fetch(apiUrl, { method: 'PUT', headers: githubHeaders(), body: JSON.stringify(payload) });
    if (response.ok) {
      feedbackCache = { entries: parseFeedback(content), expiresAt: Date.now() + FEEDBACK_CACHE_MS };
      return;
    }
    if (response.status === 409 || response.status === 422) continue;
    const detail = await response.json().catch(() => ({}));
    const reason = typeof detail.message === 'string' ? detail.message : 'check the token and repository permissions';
    throw new Error(`GitHub could not save the note (${response.status}: ${reason}).`);
  }
  throw new Error('GitHub had another update at the same time. Please try posting again.');
}

function commitEntry(entry) {
  const result = commitQueue.then(() => writeEntryToGitHub(entry));
  commitQueue = result.catch(() => {});
  return result;
}

const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");

  const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;

  if (pathname === '/api/feedback' && request.method === 'GET') {
    try { return sendJson(response, 200, await fetchPublicFeedback()); }
    catch (error) { return sendJson(response, 502, { error: error.message }); }
  }

  if (pathname === '/api/feedback' && request.method === 'POST') {
    try {
      if (!getGitHubToken()) return sendJson(response, 503, { error: 'GitHub is not connected yet. Add a repo-scoped token on the server.' });
      const address = request.headers['x-real-ip'] || request.socket.remoteAddress || 'unknown';
      if (rateLimited(address)) return sendJson(response, 429, { error: 'That’s a lot of notes at once. Please try again later.' });
      const body = await readJson(request);
      const name = typeof body?.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
      const message = typeof body?.message === 'string' ? body.message.trim() : '';
      if (name.length < 1 || name.length > 24) return sendJson(response, 400, { error: 'Please enter a name or nickname up to 24 characters.' });
      if (message.length < 2 || message.length > 420) return sendJson(response, 400, { error: 'Your note should be 2–420 characters long.' });
      const privateInfo = /\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:\+?\d[\d\s().-]{7,}\d)|\b(?:https?:\/\/|www\.)/i;
      if (privateInfo.test(name) || privateInfo.test(message)) {
        return sendJson(response, 400, { error: 'Please remove email addresses, phone numbers, and links. Keep personal details off the public guestbook.' });
      }
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(name + message)) {
        return sendJson(response, 400, { error: 'Please remove unusual control characters from your note.' });
      }

      const entry = { id: randomUUID(), name, message, createdAt: new Date().toISOString() };
      await commitEntry(entry);
      return sendJson(response, 201, { ok: true, entry: { name: entry.name, message: entry.message, createdAt: entry.createdAt } });
    } catch (error) {
      return sendJson(response, error.message.includes('GitHub is not connected yet') ? 503 : 502, { error: error.message || 'Could not save that note.' });
    }
  }

  if (request.method !== 'GET' || !publicFiles[pathname]) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return response.end('Not found');
  }

  const [filename, contentType] = publicFiles[pathname];
  response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
  fs.createReadStream(path.join(ROOT, filename)).pipe(response);
});

server.listen(PORT, HOST, () => {
  console.log(`About site preview available at http://${HOST}:${PORT}`);
});
