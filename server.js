const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'feedback.json');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8000);
const MAX_BODY = 5_000;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 3;
const requestsByAddress = new Map();
const publicFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/script.js': ['script.js', 'text/javascript; charset=utf-8'],
};

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]\n', { mode: 0o600 });

function readEntries() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return []; }
}

function writeEntries(entries) {
  const temporary = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, DATA_FILE);
  fs.chmodSync(DATA_FILE, 0o600);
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

const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");

  const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;

  if (pathname === '/api/feedback' && request.method === 'GET') {
    const approved = readEntries()
      .filter((entry) => entry.status === 'approved')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 100)
      .map(({ name, message, createdAt }) => ({ name, message, createdAt }));
    return sendJson(response, 200, approved);
  }

  if (pathname === '/api/feedback' && request.method === 'POST') {
    try {
      const address = request.socket.remoteAddress || 'unknown';
      if (rateLimited(address)) return sendJson(response, 429, { error: 'That’s a lot of notes at once. Please try again later.' });
      const body = await readJson(request);
      const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (name.length < 1 || name.length > 24) return sendJson(response, 400, { error: 'Please enter a name or nickname up to 24 characters.' });
      if (message.length < 2 || message.length > 420) return sendJson(response, 400, { error: 'Your note should be 2–420 characters long.' });
      const privateInfo = /\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:\+?\d[\d\s().-]{7,}\d)|\b(?:https?:\/\/|www\.)/i;
      if (privateInfo.test(name) || privateInfo.test(message)) {
        return sendJson(response, 400, { error: 'Please remove email addresses, phone numbers, and links. Keep personal details off the public guestbook.' });
      }
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(name + message)) {
        return sendJson(response, 400, { error: 'Please remove unusual control characters from your note.' });
      }

      const entries = readEntries();
      entries.push({ id: randomUUID(), name, message, createdAt: new Date().toISOString(), status: 'approved' });
      writeEntries(entries);
      return sendJson(response, 202, { ok: true });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) return sendJson(response, 400, { error: error.message || 'Could not save that note.' });
      return undefined;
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
