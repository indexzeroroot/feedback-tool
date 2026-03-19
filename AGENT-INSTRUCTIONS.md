# Agent Instructions: Feedback Tool Integration

This document tells you everything you need to set up the Feedback Tool on a new staging project. Follow these steps in order.

## What This Is

A visual feedback widget + server that lets reviewers leave notes on any staging website. Notes are tied to specific pages, tagged with viewport size, and support file attachments. An admin panel lets you manage, archive, and track feedback.

## Files You Need

All files are in this directory (`~/Documents/FeedbackTool/`):

| File | Purpose |
|---|---|
| `server.js` | Express server - API + persistence + GitHub backup |
| `feedback-tool.js` | Client widget - single self-contained JS file (all CSS inlined) |
| `package.json` | Node dependencies (express, multer) |
| `Dockerfile` | Container build config |
| `.dockerignore` | Docker build exclusions |

## Step 1: Deploy the Server

### 1.1 Copy files to the deployment server

```bash
# Create project directory on the server
ssh user@server "mkdir -p /opt/feedback-tool"

# Copy the 4 core files
scp server.js package.json Dockerfile .dockerignore user@server:/opt/feedback-tool/
```

### 1.2 Build and run the Docker container

```bash
ssh user@server

cd /opt/feedback-tool
docker build -t feedback-tool:latest .

# Run with Traefik (adjust labels for your reverse proxy)
docker run -d \
  --name feedback-tool \
  --restart unless-stopped \
  --network coolify \
  -v feedback-data:/app/data/feedback \
  -e PROJECT_ID=PROJECTNAME \
  -e ALLOWED_ORIGINS=https://staging.example.com \
  -l "traefik.enable=true" \
  -l "traefik.http.routers.feedback.rule=Host(\`feedback.example.com\`)" \
  -l "traefik.http.routers.feedback.entrypoints=https" \
  -l "traefik.http.routers.feedback.tls.certresolver=letsencrypt" \
  -l "traefik.http.services.feedback.loadbalancer.server.port=3000" \
  feedback-tool:latest
```

**Replace:**
- `PROJECTNAME` - a slug for this project (e.g. `client-website`, `app-redesign`)
- `feedback.example.com` - the domain for the feedback server
- `staging.example.com` - the staging site domain (for CORS)

### 1.3 Optional: GitHub backup

Add these environment variables to enable off-server backup:
```
-e GITHUB_TOKEN=ghp_your_token_here \
-e GITHUB_REPO=yourorg/feedback-storage \
```

The repo must exist. The server auto-creates files within it.

### 1.4 Verify

```bash
curl https://feedback.example.com/health
# Should return: {"status":"ok", ...}
```

## Step 2: Configure the Widget

### 2.1 Edit feedback-tool.js

Open `feedback-tool.js` and find these two lines near the top (inside the IIFE):

```javascript
const API_BASE   = 'https://feedback.example.com/api/feedback';
const PROJECT_ID = 'PROJECTNAME';
```

Set `API_BASE` to your feedback server URL + `/api/feedback`.
Set `PROJECT_ID` to match the server's `PROJECT_ID`.

### 2.2 Embed in the staging site

**Option A - Serve from feedback server:**
Place `feedback-tool.js` in a `public/` directory on the feedback server and add to `server.js`:
```js
app.use(express.static(path.join(__dirname, 'public')));
```
Then add to the staging site's HTML:
```html
<script src="https://feedback.example.com/feedback-tool.js"></script>
```

**Option B - Include directly in the staging site:**
Copy `feedback-tool.js` into the staging site's assets and add:
```html
<script src="/feedback-tool.js"></script>
```

**Option C - Inline in the site's template/layout:**
If you control the staging site's build, add the script tag to the base layout so it loads on every page.

### Important: Add to ALL pages
The widget must be on every page to capture page-specific feedback. Add the script tag to your site's base template, layout, or `<head>`.

## Step 3: Test

1. Open the staging site in a browser
2. You should see a small pencil icon (✏️) in the bottom-right corner
3. Click it, type a note, click save
4. Open admin panel: add `?fbadmin=1` to the URL or press `Ctrl+Shift+A`
5. Your note should appear in the admin panel
6. Try: mark as done, delete, archive

## How It Works (for context)

### Widget behavior
- Floating button cluster in bottom-right corner
- Click pencil to add a note (text input + optional file upload)
- Notes are saved with: text, page path, viewport (auto-detected), timestamp
- Widget auto-detects language from `<html lang="de">` (German) or defaults to English
- All styles are inlined in the JS - no external CSS, no style conflicts with the host site
- Uses Shadow DOM-like isolation (all selectors scoped to `#fb-root`)

### Admin panel
- Keyboard shortcut: `Ctrl+Shift+A`
- URL trigger: `?fbadmin=1`
- Views: active notes (filterable by status) + archived rounds
- Archive button: freezes current batch as a numbered round (r1, r2, r3...), clears active queue
- Each archived round can be browsed; individual notes can be copied back to active

### Data flow
```
User clicks save
  -> POST /api/feedback (note saved to local JSON + GitHub backup)
  -> Widget shows success toast

Admin marks done
  -> POST /api/feedback (action: update-status)
  -> Local state updates, re-renders

Admin archives
  -> POST /api/feedback (action: archive)
  -> Active notes frozen into archive JSON
  -> Active queue cleared
  -> Round auto-named: r1, r2, r3...
```

### Multi-project
One server supports multiple projects. Each project has separate notes, archives, and file storage. Just use different `PROJECT_ID` values.

## Updating the Server

To update after code changes:

```bash
cd /opt/feedback-tool
docker stop feedback-tool && docker rm feedback-tool
docker build -t feedback-tool:latest .
# Re-run the docker run command from Step 1.2
```

The Docker volume (`feedback-data`) persists across rebuilds - no data loss.

## Updating the Widget

Just replace `feedback-tool.js` on the staging site or on the feedback server. Users get the new version on next page load.

## Troubleshooting

| Problem | Fix |
|---|---|
| CORS errors in browser console | Set `ALLOWED_ORIGINS` to include the staging site domain |
| Widget not showing | Check browser console for JS errors; verify script tag loads |
| Notes not saving | Check `/health` endpoint; verify `API_BASE` in widget matches server |
| Files not uploading | Check file type is allowed (images, PDFs, docs); max 20MB |
| Data gone after rebuild | Ensure Docker volume is mounted (`-v feedback-data:/app/data/feedback`) |
| GitHub sync failing | Check `GITHUB_TOKEN` permissions; repo must exist |
