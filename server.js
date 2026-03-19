/**
 * Feedback Tool Server v1.0
 *
 * Standalone feedback collection server for staging/review environments.
 * Collects visual feedback notes from a client-side widget, with:
 *   - Note CRUD (create, read, update status, delete)
 *   - File attachments (images, PDFs, documents)
 *   - Round-based archiving (freeze + clear active batch)
 *   - Copy archived notes back to active batch
 *   - Rate limiting for public submissions (admin ops exempt)
 *
 * Persistence:
 *   Primary:  Docker volume at DATA_DIR (survives restarts/rebuilds/reboots)
 *   Backup:   GitHub repo (off-server, permanent, per-project files)
 *   Fallback: On startup, if local is empty but GitHub has data - restore automatically
 *
 * Environment variables:
 *   PORT             - Server port (default: 3000)
 *   DATA_DIR         - Feedback data directory (default: /app/data/feedback)
 *   PROJECT_ID       - Default project identifier (default: "feedback")
 *   GITHUB_TOKEN     - GitHub PAT for backup sync (optional)
 *   GITHUB_REPO      - GitHub repo for backup (default: "indexzeroroot/feedback-storage")
 *   ALLOWED_ORIGINS  - Comma-separated CORS origins (empty = allow all)
 */

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const https   = require('https');
const crypto  = require('crypto');
const multer  = require('multer');

const app        = express();
const PORT       = process.env.PORT            || 3000;
const DATA_DIR   = process.env.DATA_DIR        || '/app/data/feedback';
const PROJECT_ID = process.env.PROJECT_ID      || 'feedback';
const GH_TOKEN   = process.env.GITHUB_TOKEN;
const GH_REPO   = process.env.GITHUB_REPO     || 'indexzeroroot/feedback-storage';
const FILES_DIR  = path.join(DATA_DIR, 'files');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
const ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml',
  'application/pdf', 'text/plain', 'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const STARTUP_TIME = new Date().toISOString();

// -- Middleware ---------------------------------------------------------------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Request logging
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    const start = Date.now();
    res.on('finish', () => {
      console.log(`[${req.method}] ${req.path} ${res.statusCode} ${Date.now() - start}ms`);
    });
  }
  next();
});

// CORS
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length === 0 || (origin && ALLOWED_ORIGINS.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  next();
});

// -- Health check -------------------------------------------------------------
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), startedAt: STARTUP_TIME, version: '1.0' });
});

// -- GitHub sync --------------------------------------------------------------
function ghRequest(method, ghPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: 'api.github.com',
      path: ghPath,
      method,
      headers: {
        'Authorization': `token ${GH_TOKEN}`,
        'User-Agent':    'feedback-tool-server',
        'Content-Type':  'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, res => {
      let out = '';
      res.on('data', c => out += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(out) }); }
        catch { resolve({ status: res.statusCode, body: out }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function syncToGitHub(ghPath, content, message) {
  if (!GH_TOKEN) return;
  try {
    const get = await ghRequest('GET', `/repos/${GH_REPO}/contents/${ghPath}`);
    const sha = get.body?.sha;
    await ghRequest('PUT', `/repos/${GH_REPO}/contents/${ghPath}`, {
      message,
      content: Buffer.from(content).toString('base64'),
      ...(sha ? { sha } : {}),
    });
    console.log(`[github] Synced ${ghPath}`);
  } catch (err) {
    console.error('[github] Sync failed:', err.message);
  }
}

async function restoreFromGitHub(ghPath) {
  if (!GH_TOKEN) return null;
  try {
    const res = await ghRequest('GET', `/repos/${GH_REPO}/contents/${ghPath}`);
    if (res.status !== 200) return null;
    return Buffer.from(res.body.content, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

// -- File helpers -------------------------------------------------------------
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function activePath(project) {
  ensureDir(DATA_DIR);
  return path.join(DATA_DIR, `${project}.json`);
}

function archiveDir() {
  const d = path.join(DATA_DIR, 'archive');
  ensureDir(d);
  return d;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// On startup: if local active file is missing/empty but GitHub has it, restore
async function maybeRestore(project) {
  const aFile = activePath(project);
  const local = readJson(aFile);
  if (local && local.length > 0) return;
  const remote = await restoreFromGitHub(`active/${project}.json`);
  if (!remote) return;
  try {
    const parsed = JSON.parse(remote);
    if (parsed.length > 0) {
      fs.writeFileSync(aFile, remote, 'utf8');
      console.log(`[restore] Restored ${parsed.length} notes for ${project} from GitHub`);
    }
  } catch {}
}

// -- File upload (multer) -----------------------------------------------------
const _fileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const project = ((req.query.project) || PROJECT_ID).replace(/[^a-z0-9-]/gi, '-');
    const dir = path.join(FILES_DIR, project);
    ensureDir(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
    const id  = Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex');
    cb(null, id + ext);
  },
});
const _fileUpload = multer({ storage: _fileStorage, limits: { fileSize: 20 * 1024 * 1024 } });

// -- POST /api/feedback/upload ------------------------------------------------
app.post('/api/feedback/upload', _fileUpload.single('file'), (req, res) => {
  if (!checkRateLimit(req.ip)) {
    if (req.file) try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(429).json({ error: 'Too many requests. Please wait.' });
  }
  if (!req.file) return res.status(400).json({ error: 'No file provided' });
  if (!ALLOWED_MIME.has(req.file.mimetype)) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'File type not allowed: ' + req.file.mimetype });
  }
  const project = ((req.query.project) || PROJECT_ID).replace(/[^a-z0-9-]/gi, '-');
  const url     = `/api/feedback/files/${project}/${req.file.filename}`;
  console.log(`[upload] ${req.file.originalname} -> ${url} (${req.file.size}B)`);
  return res.status(201).json({
    success: true,
    file: {
      id:           path.parse(req.file.filename).name,
      name:         req.file.filename,
      originalName: req.file.originalname,
      size:         req.file.size,
      type:         req.file.mimetype,
      url,
    },
  });
});

// -- GET /api/feedback/files/:project/:filename -------------------------------
app.get('/api/feedback/files/:project/:filename', (req, res) => {
  const project  = req.params.project.replace(/[^a-z0-9-]/gi, '-');
  const filename = path.basename(req.params.filename);
  const filePath = path.join(FILES_DIR, project, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
  res.sendFile(filePath, { root: '/' });
});

// -- Rate limiter (in-memory, per IP) -----------------------------------------
const _rateLimits = new Map();
const RATE_WINDOW_MS  = 10000; // 10 seconds
const RATE_MAX_WRITES = 2;     // max 2 writes per window

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = _rateLimits.get(ip);
  if (!entry || now - entry.start > RATE_WINDOW_MS) {
    _rateLimits.set(ip, { start: now, count: 1 });
    return true;
  }
  entry.count++;
  return entry.count <= RATE_MAX_WRITES;
}

// Clean up stale entries every 60s
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS * 2;
  for (const [ip, entry] of _rateLimits) {
    if (entry.start < cutoff) _rateLimits.delete(ip);
  }
}, 60000);

// -- /api/feedback (main endpoint) --------------------------------------------
app.all('/api/feedback', async (req, res) => {
  const project = ((req.query.project || req.body?.project) || PROJECT_ID).replace(/[^a-z0-9-]/gi, '-');
  const aFile   = activePath(project);

  try {
    // -- GET ------------------------------------------------------------------
    if (req.method === 'GET') {
      // List all archived rounds
      if (req.query.archives) {
        const dir   = archiveDir();
        const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
        const roundFiles = files
          .filter(f => f.startsWith(project + '-') && f.endsWith('.json'))
          .sort();
        const rounds = [];
        for (const f of roundFiles) {
          const name = f.replace(project + '-', '').replace('.json', '');
          const data = readJson(path.join(dir, f));
          rounds.push({
            name,
            label: (data && data.roundLabel) || name,
            archivedAt: data && data.archivedAt,
            totalNotes: (data && data.totalNotes) || 0,
          });
        }
        return res.json({ project, rounds });
      }

      // Get a specific archive round
      if (req.query.archive) {
        const round = req.query.archive.replace(/[^a-z0-9-]/gi, '-');
        const file  = path.join(archiveDir(), `${project}-${round}.json`);
        const data  = readJson(file);
        if (!data) return res.status(404).json({ error: `Archive "${round}" not found` });
        return res.json(data);
      }

      // Get active notes
      const notes = readJson(aFile) || [];
      return res.json({ project, totalNotes: notes.length, notes, fetchedAt: new Date().toISOString() });
    }

    // -- POST -----------------------------------------------------------------
    if (req.method === 'POST') {
      const body = req.body || {};

      // Admin actions are exempt from rate limiting
      const isAdminAction = body.action === 'update-status' || body.action === 'archive' || body.adminCopy;
      if (!isAdminAction && !checkRateLimit(req.ip)) {
        return res.status(429).json({ error: 'Too many requests. Please wait.' });
      }

      // Archive: freeze round, clear active queue
      if (body.action === 'archive') {
        const dir = archiveDir();
        const existingFiles = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
        const existingRounds = existingFiles
          .filter(f => f.startsWith(project + '-r') && f.endsWith('.json'))
          .map(f => {
            const m = f.match(/-r(\d+)\.json$/);
            return m ? parseInt(m[1]) : 0;
          });
        const nextNum = existingRounds.length > 0 ? Math.max(...existingRounds) + 1 : 1;
        const round = `r${nextNum}`;
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const dateLabel = `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()} - ${pad(now.getHours())}:${pad(now.getMinutes())} Uhr`;
        const notes = readJson(aFile) || [];
        // Strip status from archived notes (only relevant in active queue)
        const archivedNotes = notes.map(n => {
          const { status, ...rest } = n;
          return rest;
        });
        const archive = {
          project, round,
          roundLabel: `${round} - ${dateLabel}`,
          archivedAt: now.toISOString(),
          totalNotes: archivedNotes.length,
          notes: archivedNotes,
        };
        const archiveFile = path.join(archiveDir(), `${project}-${round}.json`);
        writeJson(archiveFile, archive);
        writeJson(aFile, []);

        syncToGitHub(`archive/${project}-${round}.json`, JSON.stringify(archive, null, 2),
          `archive: ${project} round ${round} (${notes.length} notes)`);
        syncToGitHub(`active/${project}.json`, '[]',
          `clear active: ${project} after archiving round ${round}`);

        console.log(`[feedback] Archived round ${round} for ${project} (${notes.length} notes)`);
        return res.json({ success: true, round, archivedNotes: notes.length, activeCleared: true });
      }

      // Update note status (open/done)
      if (body.action === 'update-status') {
        const id = parseInt(body.id);
        const status = body.status;
        if (!id || !['open', 'done'].includes(status)) {
          return res.status(400).json({ error: 'Missing id or invalid status (open/done)' });
        }
        const notes = readJson(aFile) || [];
        const note = notes.find(n => n.id === id);
        if (!note) return res.status(404).json({ error: `Note ${id} not found` });
        note.status = status;
        writeJson(aFile, notes);
        syncToGitHub(`active/${project}.json`, JSON.stringify(notes, null, 2),
          `status #${id}: ${status} - ${project}`);
        console.log(`[feedback] Note #${id} status -> ${status} for ${project}`);
        return res.json({ success: true, id, status });
      }

      // Add new note
      const note = body.note;
      if (!note || !note.text) return res.status(400).json({ error: 'Missing note.text' });

      const notes  = readJson(aFile) || [];
      const maxId  = notes.length > 0 ? Math.max(...notes.map(n => n.id || 0)) : 0;
      note.id      = maxId + 1;
      note.savedAt = new Date().toISOString();
      note.status  = 'open';
      note.project = project;
      notes.push(note);

      writeJson(aFile, notes);
      syncToGitHub(`active/${project}.json`, JSON.stringify(notes, null, 2),
        `note #${note.id}: ${project} - ${note.page}`);

      console.log(`[feedback] Note #${note.id} saved for ${project} (${notes.length} total)`);
      return res.status(201).json({ success: true, note, totalNotes: notes.length });
    }

    // -- DELETE ---------------------------------------------------------------
    if (req.method === 'DELETE') {
      const id = parseInt(req.query.id);
      if (!id) return res.status(400).json({ error: 'Missing id' });
      const notes    = readJson(aFile) || [];
      const filtered = notes.filter(n => n.id !== id);
      if (filtered.length === notes.length) {
        return res.status(404).json({ error: `Note ${id} not found` });
      }
      writeJson(aFile, filtered);
      syncToGitHub(`active/${project}.json`, JSON.stringify(filtered, null, 2),
        `delete note #${id}: ${project}`);
      return res.json({ success: true, deleted: id, totalNotes: filtered.length });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[feedback] Error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// -- Start --------------------------------------------------------------------
app.listen(PORT, async () => {
  console.log(`Feedback Tool v1.0 on port ${PORT}`);
  console.log(`Data dir: ${DATA_DIR}`);
  console.log(`Project:  ${PROJECT_ID}`);
  console.log(`GitHub:   ${GH_TOKEN ? GH_REPO : 'disabled (no GITHUB_TOKEN)'}`);
  console.log(`CORS:     ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : 'all (no ALLOWED_ORIGINS set)'}`);
  console.log(`Health:   /health`);
  await maybeRestore(PROJECT_ID);
});
