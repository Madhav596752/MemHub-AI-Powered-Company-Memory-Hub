# MemHub — AI-Powered Company Memory Hub

MemHub is a company knowledge platform. Teams upload documents and **meeting recordings**, and MemHub indexes them so anyone can:

- **Ask questions** and get answers with cited sources (RAG)
- **Search** documents and meetings semantically
- **Explore a knowledge graph** of people, projects, technologies and decisions (GraphRAG)
- **Upload meeting recordings** (mp3 / wav / m4a / mp4 / webm) and get a transcript, AI summary and action items
- **Manage users** with roles (ADMIN / MEMBER), scoped per company

> This guide is written for **Windows + PowerShell**. Linux/macOS differences are marked.

---

## 1. What runs where

You will run up to **5 programs**, each in its **own terminal**.

| Terminal | Program | Port | Required? |
| --- | --- | --- | --- |
| 1 | Backend API (Node + Express + Prisma) | 5000 | Yes |
| 2 | Frontend (React + Vite) | 5173 | Yes |
| 3 | Embedding service (Python, ChromaDB) | 8001 | Yes (search / ask) |
| 4 | Transcription service (Python, Whisper via Groq) | 8003 | Only for **meeting recordings** |
| 5 | NLP service (Python, spaCy) | 8002 | Optional (knowledge graph) |

Also needed running in the background: **PostgreSQL** (port 5432). Optional: **Neo4j** (graph), **Redis** (cache).

---

## 2. Install these first (one time)

| Tool | Version | Check |
| --- | --- | --- |
| Node.js | 20.16+ or 22.3+ (**not 18**) | `node -v` |
| Python | 3.10+ | `python --version` |
| PostgreSQL | any recent | `psql --version` |
| Git | any | `git --version` |
| **ffmpeg** | any recent | `ffmpeg -version` and `ffprobe -version` |
| Cloudinary account | free tier | https://cloudinary.com |
| Groq API key | free | https://console.groq.com |

Install ffmpeg (needed for recordings):

```powershell
winget install Gyan.FFmpeg
```

**Close ALL terminals and VS Code afterwards and open new ones**, otherwise they do not see ffmpeg. Linux: `sudo apt install ffmpeg` · macOS: `brew install ffmpeg`.

Create the database once:

```powershell
psql -U postgres -c "CREATE DATABASE memhub;"
```

---

## 3. Get the code

```powershell
git clone https://github.com/Madhav596752/MemHub-AI-Powered-Company-Memory-Hub
cd MemHub-AI-Powered-Company-Memory-Hub
```

All commands below start from this **project root** (the folder with the root `package.json`) unless a step says `cd`.

---

## 4. One-time setup

### 4.1 Frontend dependencies — Terminal 2 (run once)

```powershell
npm install
```

### 4.2 Backend dependencies and config — Terminal 1 (run once)

```powershell
cd server
npm install
copy .env.example .env
```

Generate random secrets (run this command **once per secret**, you need several; copy each output):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Open `server\.env` in an editor and fill in **at least** these:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `postgresql://postgres:YOUR_PG_PASSWORD@localhost:5432/memhub?schema=public` |
| `JWT_ACCESS_SECRET` | random secret #1 |
| `JWT_REFRESH_SECRET` | random secret #2 (different) |
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET` | from your Cloudinary dashboard |
| `EMBEDDING_SERVICE_TOKEN` | random secret #3 |
| `GROQ_API_KEY` | your Groq key (answers, summaries **and** transcription) |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | random secret #4 |
| `TRANSCRIPTION_SERVICE_TOKEN` | random secret #5 (needed for recordings) |
| `NLP_SERVICE_TOKEN` | random secret #6 (only if you run the NLP service; must differ from the embedding token) |

Never commit `server\.env`. It is already in `.gitignore`.

Create the database tables:

```powershell
npx prisma generate
npx prisma migrate deploy
cd ..
```

### 4.3 Embedding service — Terminal 3 (run once)

```powershell
cd server\embedding-service
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

If PowerShell blocks the activate script, run this once and try again:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

(Linux/macOS: `source .venv/bin/activate`.) The first start downloads a ~90 MB model.

### 4.4 Transcription service — Terminal 4 (run once, for recordings)

```powershell
cd server\transcription-service
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 4.5 NLP service — Terminal 5 (run once, optional)

```powershell
cd server\nlp-service
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m spacy download en_core_web_sm
```

---

## 5. Run the project — every time, terminal by terminal

Start them in this order. Keep every terminal open.

### Terminal 1 — Backend (port 5000)

```powershell
cd server
npm run dev
```

You should see `MemHub API running on http://localhost:5000` and a `[transcription] ...` line. That line tells you if the transcription service, ffmpeg and the Groq key are OK.

### Terminal 2 — Frontend (port 5173)

```powershell
npm run dev
```

Open **http://localhost:5173**.

### Terminal 3 — Embedding service (port 8001)

```powershell
cd server\embedding-service
.venv\Scripts\Activate.ps1
$env:EMBEDDING_SERVICE_TOKEN = "PASTE_THE_SAME_VALUE_AS_IN_server\.env"
uvicorn app:app --host 127.0.0.1 --port 8001
```

### Terminal 4 — Transcription service (port 8003)

```powershell
cd server\transcription-service
.venv\Scripts\Activate.ps1
ffmpeg -version
uvicorn app:app --host 127.0.0.1 --port 8003
```

It reads `TRANSCRIPTION_SERVICE_TOKEN` and `GROQ_API_KEY` from `server\.env` by itself. `ffmpeg -version` must print a version **in this same terminal**, otherwise recordings fail with `ffmpeg_missing`.

Check it: open **http://localhost:8003/health**. You want `"ffmpeg": true` and `"groqConfigured": true`.

### Terminal 5 — NLP service (port 8002, optional)

```powershell
cd server\nlp-service
.venv\Scripts\Activate.ps1
$env:NLP_SERVICE_TOKEN = "PASTE_THE_SAME_VALUE_AS_IN_server\.env"
uvicorn app:app --host 127.0.0.1 --port 8002
```

---

## 6. Use it

1. Open http://localhost:5173 and **Register** (the first user of a company becomes ADMIN).
2. **Documents** → upload PDF / DOCX / TXT.
3. **Meetings** → add a transcript, or upload a recording. A recording goes through: transcribing → summarizing → indexing. Status is shown on the meeting.
4. **AI Assistant** and **Search** → ask questions about your documents and meetings.

If a meeting shows **Failed**, press **Retry**. It continues from the step that failed and never transcribes twice.

---

## 7. Troubleshooting

Look at the terminal that shows the error. For recordings, the error code appears in Terminal 4 as `job ... failed: <code>`.

| Code / message | Meaning | Fix |
| --- | --- | --- |
| `ffmpeg_missing` | The transcription service cannot find ffmpeg | Install ffmpeg, **close all terminals / VS Code**, open a new one, run `ffmpeg -version`, restart Terminal 4. Check `/health` shows `"ffmpeg": true` |
| "transcription service is not reachable" | Terminal 4 is not running | Start Terminal 4 |
| "rejected this server… TRANSCRIPTION_SERVICE_TOKEN" | Token differs | Use one identical value in `server\.env`, restart Terminals 1 and 4 |
| `provider_auth` / "check GROQ_API_KEY" | Groq key missing or wrong | Set `GROQ_API_KEY` in `server\.env`, restart Terminal 4 |
| `provider_rate_limited` / "Part N of M" | Groq is busy or limit reached | Wait a minute, press Retry |
| `no_audio_stream` / `empty_transcript` | File has no audio or no speech | Use another file |
| "Processing failed unexpectedly" | Often an old Node version | `node -v` must be 20+. Read Terminal 1 for `[meeting-job]` lines |
| "recording file is no longer on the server" | The saved file is gone | Upload the meeting again |
| Search / ask returns nothing | Embedding service not running or token mismatch | Start Terminal 3 with the same `EMBEDDING_SERVICE_TOKEN` |
| `prisma migrate deploy` fails | Wrong `DATABASE_URL` or database missing | Check the password and that `memhub` exists |
| Port already in use | Another copy is running | Close the old terminal, or change the port |

Quick health checks (browser):

- http://localhost:5000 (backend)
- http://localhost:8001/health (embedding)
- http://localhost:8003/health (transcription)
- http://localhost:8002/health (NLP)

---

## 8. Push your changes to GitHub

```powershell
git status
git add -A
git commit -m "Describe your change"
git push origin main
```

Check `git status` first: **`server\.env` must not appear**. If you ever pushed a real key by mistake, create a new key and use it from then on.

---

## 9. Optional extras

- **Neo4j** (knowledge graph): set `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD` in `server\.env`, then run Terminal 5.
- **Redis** (cache and shared rate limits): set `REDIS_URL=redis://localhost:6379`.
- **Local Whisper instead of Groq**: in `server\.env` set `TRANSCRIPTION_PROVIDER=local`, install `pip install -r requirements-local.txt` in the transcription service, restart Terminal 4.
- **Tests**: `cd server` then `npm test` (backend), `npm test` in the root (frontend).
