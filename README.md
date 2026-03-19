# Feedback Tool

A visual feedback collection tool for staging and review environments. Embed a lightweight widget on any website to let reviewers leave page-specific notes with screenshots, file attachments, and viewport tags. Manage everything through a built-in admin panel.

## Architecture

```
┌──────────────────────────────┐
│  Client Website (staging)    │
│  ┌────────────────────────┐  │
│  │  feedback-tool.js      │  │  ← Single JS file, self-contained
│  │  (widget + admin UI)   │  │     No dependencies, no CSS files
│  └──────────┬─────────────┘  │
└─────────────┼────────────────┘
              │ API calls
              ▼
┌──────────────────────────────┐
│  Feedback Server (Docker)    │
│  ┌────────────────────────┐  │
│  │  server.js (Express)   │  │
│  │  - /api/feedback       │  │  ← REST API for notes
│  │  - /api/feedback/upload│  │  ← File uploads
│  │  - /health             │  │  ← Health check
│  └──────────┬─────────────┘  │
│             │                │
│  ┌──────────▼─────────────┐  │
│  │  Docker Volume         │  │  ← Primary storage (JSON files)
│  │  /app/data/feedback    │  │
│  └──────────┬─────────────┘  │
└─────────────┼────────────────┘
              │ async backup
              ▼
┌──────────────────────────────┐
│  GitHub Repository           │  ← Off-server backup (optional)
│  feedback-storage            │
└──────────────────────────────┘
```

## Quick Start

### 1. Deploy the Server

```bash
# On your server
mkdir -p /opt/feedback-tool
# Copy server.js, package.json, Dockerfile to /opt/feedback-tool

cd /opt/feedback-tool
docker build -t feedback-tool:latest .

docker run -d \
  --name feedback-tool \
  --restart unless-stopped \
  --network coolify \
  -v feedback-data:/app/data/feedback \
  -e PROJECT_ID=myproject \
  -e GITHUB_TOKEN=ghp_xxxx \
  -e GITHUB_REPO=yourorg/feedback-storage \
  -e ALLOWED_ORIGINS=https://staging.example.com \
  -l "traefik.enable=true" \
  -l "traefik.http.routers.feedback.rule=Host(\`feedback.example.com\`)" \
  -l "traefik.http.routers.feedback.entrypoints=https" \
  -l "traefik.http.routers.feedback.tls.certresolver=letsencrypt" \
  -l "traefik.http.services.feedback.loadbalancer.server.port=3000" \
  feedback-tool:latest
```

### 2. Embed the Widget

Add this single script tag to every page of your staging site:

```html
<script
  src="https://feedback.example.com/api/feedback/widget"
  data-project="myproject"
  data-api="https://feedback.example.com/api/feedback"
></script>
```

Or self-host the widget file (see [Client Integration](#client-integration) below).

### 3. Open the Admin Panel

- **URL:** `https://staging.example.com/?fbadmin=1`
- **Keyboard:** `Ctrl+Shift+A` on any page with the widget embedded

## Features

### For Reviewers (Widget)
- Click the ✏️ floating button to add a feedback note
- Notes are tied to the current page path
- Viewport detection (desktop/tablet/mobile) - auto-tagged on each note
- Attach files (images, PDFs, documents up to 20MB)
- Bilingual UI (German/English, auto-detected from `<html lang>`)

### For Admins (Panel)
- View all notes, grouped by date, with page path and viewport tags
- Filter: All / Open / Done
- Mark notes as done (checkmark) or reopen (cross)
- Delete individual notes
- **Archive round:** Freeze the current batch, clear the active queue, auto-named (r1, r2, r3...)
- **Browse archived rounds:** Click any past round to see its notes
- **Copy to active:** Re-open a forgotten note from an old round into the current batch
- Duplicate detection prevents re-copying the same note twice

## Server Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |
| `DATA_DIR` | `/app/data/feedback` | Path to feedback data directory |
| `PROJECT_ID` | `feedback` | Default project identifier |
| `GITHUB_TOKEN` | (none) | GitHub PAT for backup sync (optional) |
| `GITHUB_REPO` | `indexzeroroot/feedback-storage` | GitHub repo for backup |
| `ALLOWED_ORIGINS` | (all) | Comma-separated CORS origins |

## Client Integration

The widget is a single self-contained JavaScript file (`feedback-tool.js`) with all CSS inlined. No external dependencies.

### Option A: Served from the Feedback Server

If you want the feedback server to also serve the widget, place `feedback-tool.js` in a `public/` directory alongside `server.js` and add static serving:

```js
// Add to server.js before the listen() call:
app.use(express.static(path.join(__dirname, 'public')));
```

Then embed via:
```html
<script src="https://feedback.example.com/feedback-tool.js"></script>
```

### Option B: Embedded Directly in the Staging Site

Copy `feedback-tool.js` into your staging site's assets and reference it locally:
```html
<script src="/assets/feedback-tool.js"></script>
```

### Configuration (in feedback-tool.js)

At the top of the file, configure these constants:

```javascript
const API_BASE   = 'https://feedback.example.com/api/feedback';  // Your server URL
const PROJECT_ID = 'myproject';                                    // Must match server
```

The widget auto-detects:
- **Language:** From `<html lang="de">` (German) or defaults to English
- **Current page:** From `window.location.pathname`
- **Viewport:** From `window.innerWidth` (mobile < 768, tablet < 1024, desktop >= 1024)

## API Reference

All endpoints are under `/api/feedback`.

### GET /api/feedback?project=X
Returns active notes for the project.
```json
{
  "project": "myproject",
  "totalNotes": 3,
  "notes": [
    {
      "id": 1,
      "text": "Button is misaligned",
      "page": "/about",
      "viewport": "mobile",
      "status": "open",
      "savedAt": "2026-03-19T12:00:00Z",
      "files": []
    }
  ],
  "fetchedAt": "2026-03-19T13:00:00Z"
}
```

### GET /api/feedback?project=X&archives=1
Lists all archived rounds.

### GET /api/feedback?project=X&archive=r1
Returns notes from a specific archived round.

### POST /api/feedback
Create a note, update status, or archive.

**New note:**
```json
{
  "project": "myproject",
  "note": { "text": "Fix this button", "page": "/contact", "viewport": "desktop" }
}
```

**Update status:**
```json
{
  "project": "myproject",
  "action": "update-status",
  "id": 1,
  "status": "done"
}
```

**Archive round:**
```json
{
  "project": "myproject",
  "action": "archive"
}
```

### POST /api/feedback/upload?project=X
Upload a file attachment. Multipart form with field name `file`.

### DELETE /api/feedback?project=X&id=1
Delete a note by ID.

### GET /health
Health check endpoint.

## Data Storage

### Local (Primary)
```
/app/data/feedback/
  myproject.json           # Active notes
  archive/
    myproject-r1.json      # Archived round 1
    myproject-r2.json      # Archived round 2
  files/
    myproject/
      abc123.png           # Uploaded attachments
```

### GitHub Backup (Optional)
When `GITHUB_TOKEN` is set, every write syncs to GitHub:
```
feedback-storage/
  active/myproject.json
  archive/myproject-r1.json
  archive/myproject-r2.json
```

On startup, if local data is empty but GitHub has data, the server auto-restores.

## Multi-Project Support

One server can handle multiple projects. Each project has its own notes, archives, and files. The `project` parameter is passed in every API call and in the widget config.

Example: Run one feedback server for all staging sites:
- `project=website-redesign`
- `project=mobile-app`
- `project=admin-dashboard`

## Deployment Checklist

- [ ] Server deployed and accessible via HTTPS
- [ ] Docker volume mounted for persistence
- [ ] `ALLOWED_ORIGINS` set to staging site domain(s)
- [ ] `PROJECT_ID` configured (or passed per-request)
- [ ] `feedback-tool.js` configured with correct `API_BASE` and `PROJECT_ID`
- [ ] Widget script tag added to all staging pages
- [ ] Verify: open staging site, click pencil icon, submit a test note
- [ ] Verify: open admin panel (`?fbadmin=1`), see the test note
- [ ] Optional: `GITHUB_TOKEN` set for off-server backup
- [ ] Optional: Health check monitoring on `/health`
