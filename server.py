#!/usr/bin/env python3
import json
import base64
import cgi
import io
import importlib.util
import mimetypes
import os
import pathlib
import secrets
import time
import hmac
import uuid
import shutil
import sqlite3
import subprocess
import hashlib
import threading
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


ROOT = pathlib.Path(__file__).resolve().parent
DATA_DIR = pathlib.Path(os.environ.get("OCS_DATA_DIR", ROOT / "data")).resolve()
ASSET_DIR = DATA_DIR / "assets"
ASSET_DIR.mkdir(parents=True, exist_ok=True)
PROJECT_DIR = DATA_DIR / "projects"
PROJECT_DIR.mkdir(parents=True, exist_ok=True)
VERSION_DIR = DATA_DIR / "versions"
VERSION_DIR.mkdir(parents=True, exist_ok=True)
HOST = os.environ.get("OCS_HOST", "127.0.0.1")
PORT = int(os.environ.get("OCS_PORT", "8788"))
MAX_BODY = 100 * 1024 * 1024
MAX_CONCURRENT_JOBS = max(1, int(os.environ.get("OCS_MAX_CONCURRENT_JOBS", "2")))
MAX_PENDING_JOBS = max(MAX_CONCURRENT_JOBS, int(os.environ.get("OCS_MAX_PENDING_JOBS", "50")))
ALLOW_SYNC_TOOLS = os.environ.get("OCS_ALLOW_SYNC_TOOLS", "0").strip().lower() in ("1", "true", "yes")
ADMIN_PASSWORD = os.environ.get("OCS_ADMIN_PASSWORD", "")
SESSION_TTL = 7 * 24 * 60 * 60
PROVIDER_FILE = DATA_DIR / "providers.enc"
SECRET_FILE = DATA_DIR / ".secret"
DATABASE_FILE = DATA_DIR / "open-canvas-studio.sqlite3"
JOBS = {}
JOBS_LOCK = threading.Lock()
JOB_EXECUTOR = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_JOBS, thread_name_prefix="ocs-job")
LOGIN_ATTEMPTS = {}
LOGIN_LOCK = threading.Lock()


def safe_identifier(value):
    decoded = urllib.parse.unquote(str(value or ""))
    if "/" in decoded or "\\" in decoded:
        return ""
    candidate = pathlib.Path(decoded).name
    if candidate and len(candidate) <= 160 and all(character.isalnum() or character in "-_" for character in candidate):
        return candidate
    return ""


def safe_asset_name(value):
    decoded = urllib.parse.unquote(str(value or ""))
    if not decoded or "/" in decoded or "\\" in decoded:
        return ""
    candidate = pathlib.Path(decoded).name
    return candidate if candidate == decoded and len(candidate) <= 255 else ""


def login_blocked(client_key):
    now = time.time()
    with LOGIN_LOCK:
        attempts = [stamp for stamp in LOGIN_ATTEMPTS.get(client_key, []) if now - stamp < 600]
        LOGIN_ATTEMPTS[client_key] = attempts
        return len(attempts) >= 8


def register_login_failure(client_key):
    with LOGIN_LOCK:
        LOGIN_ATTEMPTS.setdefault(client_key, []).append(time.time())


def clear_login_attempts(client_key):
    with LOGIN_LOCK:
        LOGIN_ATTEMPTS.pop(client_key, None)


def database_connection():
    connection = sqlite3.connect(DATABASE_FILE, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA foreign_keys=ON")
    return connection


def init_database():
    with database_connection() as connection:
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                expires_at REAL NOT NULL,
                created_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                status TEXT NOT NULL,
                progress INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL,
                started_at REAL,
                finished_at REAL,
                payload_json TEXT NOT NULL,
                result_json TEXT,
                error TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS jobs_created_at ON jobs(created_at DESC);
            CREATE TABLE IF NOT EXISTS assets (
                file_name TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                created_at REAL NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                favorite INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS shares (
                token_hash TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                created_at REAL NOT NULL,
                expires_at REAL
            );
            CREATE INDEX IF NOT EXISTS shares_project_id ON shares(project_id);
            """
        )
        connection.execute("DELETE FROM sessions WHERE expires_at <= ?", (time.time(),))
    os.chmod(DATABASE_FILE, 0o600)


def token_digest(token):
    return hashlib.sha256(str(token or "").encode("utf-8")).hexdigest()


def save_session(token, expires_at):
    now = time.time()
    with database_connection() as connection:
        connection.execute(
            "INSERT OR REPLACE INTO sessions(token_hash, expires_at, created_at) VALUES (?, ?, ?)",
            (token_digest(token), expires_at, now),
        )


def validate_session(token):
    if not token:
        return False
    now = time.time()
    digest = token_digest(token)
    with database_connection() as connection:
        row = connection.execute("SELECT expires_at FROM sessions WHERE token_hash = ?", (digest,)).fetchone()
        if not row or row["expires_at"] <= now:
            connection.execute("DELETE FROM sessions WHERE token_hash = ?", (digest,))
            return False
        connection.execute("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", (now + SESSION_TTL, digest))
    return True


def delete_session(token):
    with database_connection() as connection:
        connection.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest(token),))


def load_share(token):
    now = time.time()
    with database_connection() as connection:
        row = connection.execute(
            "SELECT project_id, created_at, expires_at FROM shares WHERE token_hash = ?",
            (token_digest(token),),
        ).fetchone()
        if row and row["expires_at"] and row["expires_at"] <= now:
            connection.execute("DELETE FROM shares WHERE token_hash = ?", (token_digest(token),))
            return None
    return dict(row) if row else None


def create_share(project_id, expires_days=30):
    token = secrets.token_urlsafe(24)
    try:
        days = int(expires_days)
    except (TypeError, ValueError):
        days = 30
    expires_at = time.time() + max(1, min(365, days)) * 86400
    with database_connection() as connection:
        connection.execute("DELETE FROM shares WHERE project_id = ?", (project_id,))
        connection.execute(
            "INSERT INTO shares(token_hash, project_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (token_digest(token), project_id, time.time(), expires_at),
        )
    return token, expires_at


def delete_project_shares(project_id):
    with database_connection() as connection:
        connection.execute("DELETE FROM shares WHERE project_id = ?", (project_id,))


def referenced_asset_names(value):
    names = set()
    if isinstance(value, dict):
        for item in value.values():
            names.update(referenced_asset_names(item))
    elif isinstance(value, list):
        for item in value:
            names.update(referenced_asset_names(item))
    elif isinstance(value, str) and value.startswith("/assets/"):
        name = safe_asset_name(value.removeprefix("/assets/").split("?", 1)[0])
        if name:
            names.add(name)
    return names


def public_share_project(project):
    value = json.loads(json.dumps(project))
    data = value.get("data") if isinstance(value.get("data"), dict) else {}
    data["tasks"] = []
    page_groups = list(data.get("pages") or [])
    if isinstance(data.get("nodes"), list):
        page_groups.append({"nodes": data["nodes"]})
    for page in page_groups:
        for node in page.get("nodes") or []:
            if not isinstance(node, dict):
                continue
            for field in ("provider", "model", "error"):
                node.pop(field, None)
            node["status"] = "idle"
    value["data"] = data
    return value


def asset_metadata_map():
    with database_connection() as connection:
        rows = connection.execute("SELECT * FROM assets").fetchall()
    return {row["file_name"]: row for row in rows}


def save_asset_metadata(file_name, display_name=None, mime=None, size=None, tags=None, favorite=None):
    target = ASSET_DIR / file_name
    stat = target.stat() if target.is_file() else None
    with database_connection() as connection:
        current = connection.execute("SELECT * FROM assets WHERE file_name = ?", (file_name,)).fetchone()
        current_tags = json.loads(current["tags_json"] or "[]") if current else []
        values = {
            "display_name": str(display_name if display_name is not None else (current["display_name"] if current else file_name))[:255],
            "mime": str(mime if mime is not None else (current["mime"] if current else mimetypes.guess_type(file_name)[0] or "application/octet-stream")),
            "size": int(size if size is not None else (current["size"] if current else stat.st_size if stat else 0)),
            "created_at": float(current["created_at"] if current else stat.st_mtime if stat else time.time()),
            "tags": tags if isinstance(tags, list) else current_tags,
            "favorite": int(bool(favorite)) if favorite is not None else int(current["favorite"] if current else 0),
        }
        clean_tags = [str(tag).strip()[:40] for tag in values["tags"] if str(tag).strip()][:20]
        connection.execute(
            """
            INSERT OR REPLACE INTO assets(file_name, display_name, mime, size, created_at, tags_json, favorite)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (file_name, values["display_name"], values["mime"], values["size"], values["created_at"], json.dumps(clean_tags, ensure_ascii=False), values["favorite"]),
        )
    return {"displayName": values["display_name"], "tags": clean_tags, "favorite": bool(values["favorite"])}


def project_revision(record):
    payload = {
        "id": record.get("id"), "name": record.get("name"), "createdAt": record.get("createdAt"),
        "updatedAt": record.get("updatedAt"), "data": record.get("data"),
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def normalize_project_record(record):
    if isinstance(record, dict) and record.get("id") and not record.get("revision"):
        record["revision"] = project_revision(record)
    return record


class Handler(SimpleHTTPRequestHandler):
    server_version = "OpenCanvasStudio/0.1"

    def translate_path(self, path):
        clean = urllib.parse.urlparse(path).path.lstrip("/") or "index.html"
        if clean.startswith("assets/"):
            target = (ASSET_DIR / clean.removeprefix("assets/")).resolve()
            if ASSET_DIR not in target.parents:
                return str(ROOT / "index.html")
            return str(target)
        target = (ROOT / clean).resolve()
        if ROOT not in target.parents and target != ROOT:
            return str(ROOT / "index.html")
        return str(target)

    def end_headers(self):
        request_path = urllib.parse.urlparse(self.path).path
        if request_path in {"/", "/index.html", "/styles.css", "/app.js"}:
            self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        if self.headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower() == "https":
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; "
            "connect-src 'self' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
        )
        super().end_headers()

    def secure_cookie_suffix(self):
        forwarded = self.headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower()
        return "; Secure" if forwarded == "https" else ""

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def cookies(self):
        result = {}
        for item in self.headers.get("Cookie", "").split(";"):
            if "=" in item:
                key, value = item.strip().split("=", 1)
                result[key] = value
        return result

    def authenticated(self):
        if not ADMIN_PASSWORD:
            return True
        token = self.cookies().get("ocs_session", "")
        return validate_session(token)

    def require_auth(self):
        if self.authenticated():
            return True
        self.send_json(401, {"ok": False, "error": "请先登录"})
        return False

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0 or length > MAX_BODY:
            raise ValueError("请求体大小无效")
        value = json.loads(self.rfile.read(length))
        if not isinstance(value, dict):
            raise ValueError("请求格式无效")
        return value

    def serve_asset(self, path, head_only=False, share_token=""):
        if share_token:
            share = load_share(share_token)
            filename = safe_asset_name(path)
            if not share or not filename:
                self.send_error(404, "Asset not found")
                return
            project_target = PROJECT_DIR / f"{share['project_id']}.json"
            try:
                project = json.loads(project_target.read_text("utf-8"))
            except (OSError, json.JSONDecodeError):
                self.send_error(404, "Asset not found")
                return
            if filename not in referenced_asset_names(project.get("data", {})):
                self.send_error(404, "Asset not found")
                return
        else:
            if not self.require_auth():
                return
            filename = safe_asset_name(path.removeprefix("/assets/"))
        target = ASSET_DIR / filename if filename else None
        if not target or not target.is_file():
            self.send_error(404, "Asset not found")
            return
        mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        size = target.stat().st_size
        start, end = 0, max(0, size - 1)
        status = 200
        range_header = self.headers.get("Range", "")
        if range_header.startswith("bytes=") and size:
            try:
                first, last = range_header.removeprefix("bytes=").split("-", 1)
                if first:
                    start = min(max(0, int(first)), size - 1)
                    end = min(int(last), size - 1) if last else size - 1
                elif last:
                    start = max(0, size - int(last))
                if start > end:
                    raise ValueError
                status = 206
            except ValueError:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
        length = end - start + 1 if size else 0
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "private, max-age=3600")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if head_only or not length:
            return
        with target.open("rb") as source:
            source.seek(start)
            remaining = length
            while remaining:
                chunk = source.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def do_HEAD(self):
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/share-assets/"):
            parts = path.removeprefix("/share-assets/").split("/", 1)
            if len(parts) != 2:
                self.send_error(404)
                return
            self.serve_asset(parts[1], head_only=True, share_token=parts[0])
            return
        if path.startswith("/assets/"):
            self.serve_asset(path, head_only=True)
            return
        super().do_HEAD()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/health":
            try:
                with database_connection() as connection:
                    connection.execute("SELECT 1").fetchone()
                writable = os.access(DATA_DIR, os.W_OK) and os.access(ASSET_DIR, os.W_OK)
                self.send_json(200 if writable else 503, {
                    "ok": writable, "service": "open-canvas-studio", "database": "ready", "storage": "ready" if writable else "readonly",
                })
            except sqlite3.Error as error:
                self.send_json(503, {"ok": False, "service": "open-canvas-studio", "database": "error", "error": str(error)})
            return
        if path == "/api/auth/status":
            self.send_json(200, {"ok": True, "required": bool(ADMIN_PASSWORD), "authenticated": self.authenticated()})
            return
        if path.startswith("/api/shares/"):
            token = path.removeprefix("/api/shares/")
            share = load_share(token)
            if not share:
                self.send_json(404, {"ok": False, "error": "分享链接不存在或已过期"})
                return
            target = PROJECT_DIR / f"{share['project_id']}.json"
            try:
                project = normalize_project_record(json.loads(target.read_text("utf-8")))
            except (OSError, json.JSONDecodeError):
                self.send_json(404, {"ok": False, "error": "分享项目不存在"})
                return
            self.send_json(200, {
                "ok": True, "project": public_share_project(project), "token": token,
                "createdAt": share["created_at"], "expiresAt": share["expires_at"],
            })
            return
        if path == "/api/system":
            if not self.require_auth():
                return
            usage = shutil.disk_usage(DATA_DIR)
            try:
                ffmpeg_path = ffmpeg_executable()
                ffmpeg_ready = True
            except ProviderError:
                ffmpeg_path, ffmpeg_ready = "", False
            background_ready = importlib.util.find_spec("rembg") is not None
            with JOBS_LOCK:
                active_jobs = sum(job.get("status") in ("queued", "running") for job in JOBS.values())
            self.send_json(200, {
                "ok": True, "version": "0.2.0", "database": "ready", "ffmpeg": ffmpeg_ready,
                "ffmpegPath": ffmpeg_path, "backgroundRemoval": background_ready,
                "diskFree": usage.free, "diskTotal": usage.total,
                "activeJobs": active_jobs, "maxConcurrentJobs": MAX_CONCURRENT_JOBS,
                "maxPendingJobs": MAX_PENDING_JOBS,
            })
            return
        if path.startswith("/assets/"):
            self.serve_asset(path)
            return
        if path.startswith("/share-assets/"):
            parts = path.removeprefix("/share-assets/").split("/", 1)
            if len(parts) != 2:
                self.send_error(404)
                return
            self.serve_asset(parts[1], share_token=parts[0])
            return
        if path == "/api/assets":
            if not self.require_auth():
                return
            assets = []
            metadata = asset_metadata_map()
            for target in sorted(ASSET_DIR.iterdir(), key=lambda item: item.stat().st_mtime, reverse=True):
                if not target.is_file():
                    continue
                mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                stat = target.stat()
                item = metadata.get(target.name)
                if not item:
                    save_asset_metadata(target.name, mime=mime, size=stat.st_size)
                    display_name, tags, favorite = target.name, [], False
                else:
                    display_name = item["display_name"]
                    try:
                        tags = json.loads(item["tags_json"] or "[]")
                    except json.JSONDecodeError:
                        tags = []
                    favorite = bool(item["favorite"])
                assets.append({
                    "name": target.name, "displayName": display_name, "url": f"/assets/{target.name}",
                    "mime": mime, "size": stat.st_size, "updatedAt": stat.st_mtime, "tags": tags, "favorite": favorite,
                })
            self.send_json(200, {"ok": True, "assets": assets[:500]})
            return
        if path == "/api/providers":
            if not self.require_auth():
                return
            providers = load_providers()
            public = {}
            for provider_id, value in providers.items():
                key = str(value.get("apiKey") or "")
                public[provider_id] = {
                    "apiUrl": str(value.get("apiUrl") or ""),
                    "configured": bool(key),
                    "maskedKey": f"{key[:4]}{'*' * max(4, len(key) - 4)}" if key else "",
                }
            self.send_json(200, {"ok": True, "providers": public})
            return
        if path == "/api/projects":
            if not self.require_auth():
                return
            projects = []
            for target in PROJECT_DIR.glob("*.json"):
                try:
                    value = normalize_project_record(json.loads(target.read_text("utf-8")))
                    if isinstance(value, dict) and value.get("id"):
                        projects.append(value)
                except (OSError, json.JSONDecodeError):
                    continue
            projects.sort(key=lambda item: str(item.get("updatedAt") or ""), reverse=True)
            self.send_json(200, {"ok": True, "projects": projects[:250]})
            return
        if path.startswith("/api/jobs/"):
            if not self.require_auth():
                return
            job_id = safe_identifier(path.removeprefix("/api/jobs/"))
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                job = load_persisted_job(job_id)
                if job:
                    with JOBS_LOCK:
                        JOBS[job_id] = job
            public = public_job(job) if job else None
            if not public:
                self.send_json(404, {"ok": False, "error": "任务不存在"})
                return
            self.send_json(200, {"ok": True, "job": public})
            return
        if path.startswith("/api/project-versions/"):
            if not self.require_auth():
                return
            parts = [safe_identifier(part) for part in path.removeprefix("/api/project-versions/").split("/") if part]
            if not parts or any(not part for part in parts) or len(parts) > 2:
                self.send_json(400, {"ok": False, "error": "版本路径无效"})
                return
            folder = VERSION_DIR / parts[0]
            if len(parts) == 1:
                versions = []
                if folder.is_dir():
                    for target in sorted(folder.glob("*.json"), reverse=True)[:30]:
                        try:
                            value = json.loads(target.read_text("utf-8"))
                            versions.append({
                                "id": target.stem,
                                "name": str(value.get("name") or "未命名项目"),
                                "createdAt": value.get("versionCreatedAt") or target.stat().st_mtime,
                            })
                        except (OSError, json.JSONDecodeError):
                            continue
                self.send_json(200, {"ok": True, "versions": versions})
                return
            target = folder / f"{parts[1]}.json"
            if not target.is_file():
                self.send_json(404, {"ok": False, "error": "版本不存在"})
                return
            self.send_json(200, {"ok": True, "project": json.loads(target.read_text("utf-8"))})
            return
        if path.startswith("/api/projects/"):
            if not self.require_auth():
                return
            project_id = safe_identifier(path.removeprefix("/api/projects/"))
            if not project_id:
                self.send_json(400, {"ok": False, "error": "项目标识无效"})
                return
            target = PROJECT_DIR / f"{project_id}.json"
            if not target.is_file():
                self.send_json(404, {"ok": False, "error": "项目不存在"})
                return
            try:
                self.send_json(200, {"ok": True, "project": normalize_project_record(json.loads(target.read_text("utf-8")))})
            except (OSError, json.JSONDecodeError):
                self.send_json(500, {"ok": False, "error": "项目文件损坏"})
            return
        super().do_GET()

    def do_DELETE(self):
        path = urllib.parse.urlparse(self.path).path
        if not self.require_auth():
            return
        if path.startswith("/api/jobs/"):
            job_id = safe_identifier(path.removeprefix("/api/jobs/"))
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job:
                    job = load_persisted_job(job_id)
                    if job:
                        JOBS[job_id] = job
                if job and job["status"] in ("queued", "running"):
                    job["status"] = "cancelled"
                    job["finishedAt"] = time.time()
                    process = job.get("process")
                    persist_job(job)
                else:
                    process = None
            if not job:
                self.send_json(404, {"ok": False, "error": "任务不存在"})
                return
            if process and process.poll() is None:
                process.terminate()
            self.send_json(200, {"ok": True, "job": public_job(job)})
            return
        if path.startswith("/api/projects/"):
            project_id = safe_identifier(path.removeprefix("/api/projects/"))
            if not project_id:
                self.send_json(400, {"ok": False, "error": "项目标识无效"})
                return
            target = PROJECT_DIR / f"{project_id}.json"
            if target.is_file():
                target.unlink()
            delete_project_shares(project_id)
            self.send_json(200, {"ok": True})
            return
        if path.startswith("/api/shares/"):
            project_id = safe_identifier(path.removeprefix("/api/shares/"))
            if not project_id:
                self.send_json(400, {"ok": False, "error": "项目标识无效"})
                return
            delete_project_shares(project_id)
            self.send_json(200, {"ok": True})
            return
        if not path.startswith("/api/assets/"):
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        filename = pathlib.Path(urllib.parse.unquote(path.removeprefix("/api/assets/"))).name
        target = (ASSET_DIR / filename).resolve()
        if ASSET_DIR not in target.parents or not target.is_file():
            self.send_json(404, {"ok": False, "error": "素材不存在"})
            return
        target.unlink()
        with database_connection() as connection:
            connection.execute("DELETE FROM assets WHERE file_name = ?", (filename,))
        self.send_json(200, {"ok": True})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/auth/login":
            client_key = self.client_address[0]
            if login_blocked(client_key):
                self.send_json(429, {"ok": False, "error": "登录尝试过多，请稍后再试"})
                return
            try:
                password = str(self.read_json().get("password") or "")
            except Exception:
                self.send_json(400, {"ok": False, "error": "登录请求无效"})
                return
            if not ADMIN_PASSWORD or hmac.compare_digest(password, ADMIN_PASSWORD):
                clear_login_attempts(client_key)
                token = secrets.token_urlsafe(32)
                save_session(token, time.time() + SESSION_TTL)
                body = json.dumps({"ok": True}, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Set-Cookie", f"ocs_session={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL}{self.secure_cookie_suffix()}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                register_login_failure(client_key)
                self.send_json(401, {"ok": False, "error": "密码错误"})
            return
        if path == "/api/auth/logout":
            delete_session(self.cookies().get("ocs_session", ""))
            body = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Set-Cookie", f"ocs_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{self.secure_cookie_suffix()}")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if not self.require_auth():
            return
        if path.startswith("/api/shares/"):
            project_id = safe_identifier(path.removeprefix("/api/shares/"))
            target = PROJECT_DIR / f"{project_id}.json" if project_id else None
            if not target or not target.is_file():
                self.send_json(404, {"ok": False, "error": "项目不存在"})
                return
            payload = self.read_json()
            token, expires_at = create_share(project_id, payload.get("expiresDays", 30))
            self.send_json(201, {"ok": True, "token": token, "expiresAt": expires_at})
            return
        if path == "/api/assets":
            self.handle_asset_upload()
            return
        if path == "/api/jobs":
            payload = self.read_json()
            kind = str(payload.get("kind") or "")
            if kind not in ("generate", "image", "video") or not isinstance(payload.get("payload"), dict):
                self.send_json(400, {"ok": False, "error": "任务类型无效"})
                return
            try:
                job = start_job(kind, payload["payload"])
            except ProviderError as error:
                self.send_json(error.status, {"ok": False, "error": str(error)})
                return
            self.send_json(202, {"ok": True, "job": public_job(job)})
            return
        if path.startswith("/api/projects/"):
            project_id = safe_identifier(path.removeprefix("/api/projects/"))
            if not project_id:
                self.send_json(400, {"ok": False, "error": "项目标识无效"})
                return
            payload = self.read_json()
            data = payload.get("data")
            if not isinstance(data, dict):
                self.send_json(400, {"ok": False, "error": "项目数据无效"})
                return
            record = {
                "id": project_id,
                "name": str(payload.get("name") or "未命名项目")[:200],
                "createdAt": str(payload.get("createdAt") or ""),
                "updatedAt": str(payload.get("updatedAt") or ""),
                "data": data,
            }
            target = PROJECT_DIR / f"{project_id}.json"
            if target.is_file():
                try:
                    existing = normalize_project_record(json.loads(target.read_text("utf-8")))
                except (OSError, json.JSONDecodeError):
                    self.send_json(500, {"ok": False, "error": "项目文件损坏"})
                    return
                base_revision = str(payload.get("baseRevision") or payload.get("revision") or "")
                if base_revision and base_revision != existing.get("revision"):
                    self.send_json(409, {
                        "ok": False, "code": "PROJECT_CONFLICT", "error": "项目已在其他设备更新",
                        "project": existing,
                    })
                    return
            record["revision"] = project_revision(record)
            encoded = json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if len(encoded) > 25 * 1024 * 1024:
                self.send_json(413, {"ok": False, "error": "项目数据过大"})
                return
            archive_project_version(project_id, target, encoded)
            temporary = PROJECT_DIR / f".{project_id}.{uuid.uuid4().hex}.tmp"
            temporary.write_bytes(encoded)
            os.chmod(temporary, 0o600)
            temporary.replace(target)
            self.send_json(200, {"ok": True, "project": record})
            return
        if path.startswith("/api/assets/"):
            filename = safe_asset_name(path.removeprefix("/api/assets/"))
            target = ASSET_DIR / filename if filename else None
            if not target or not target.is_file():
                self.send_json(404, {"ok": False, "error": "素材不存在"})
                return
            payload = self.read_json()
            tags = payload.get("tags")
            if tags is not None and not isinstance(tags, list):
                self.send_json(400, {"ok": False, "error": "标签格式无效"})
                return
            metadata = save_asset_metadata(
                filename,
                display_name=str(payload.get("displayName") or "").strip() or None,
                tags=tags,
                favorite=payload.get("favorite") if "favorite" in payload else None,
            )
            self.send_json(200, {"ok": True, "asset": {"name": filename, **metadata}})
            return
        if path.startswith("/api/providers/") and path.endswith("/test"):
            provider_id = safe_identifier(path.removeprefix("/api/providers/").removesuffix("/test"))
            if not provider_id:
                self.send_json(400, {"ok": False, "error": "供应商标识无效"})
                return
            try:
                self.send_json(200, test_provider(provider_id, self.read_json()))
            except ProviderError as error:
                self.send_json(error.status, {"ok": False, "error": str(error)})
            return
        if path.startswith("/api/providers/"):
            provider_id = pathlib.Path(path.removeprefix("/api/providers/")).name
            if not provider_id.replace("-", "").replace("_", "").isalnum():
                self.send_json(400, {"ok": False, "error": "供应商标识无效"})
                return
            payload = self.read_json()
            providers = load_providers()
            previous = providers.get(provider_id, {})
            new_key = str(payload.get("apiKey") or "").strip()
            providers[provider_id] = {
                "apiUrl": str(payload.get("apiUrl") or previous.get("apiUrl") or "").strip(),
                "apiKey": new_key or str(previous.get("apiKey") or ""),
            }
            if payload.get("clearKey") is True:
                providers[provider_id]["apiKey"] = ""
            save_providers(providers)
            self.send_json(200, {"ok": True, "configured": bool(providers[provider_id]["apiKey"])})
            return
        if path not in ("/api/generate", "/api/tools/image", "/api/tools/video"):
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        if not ALLOW_SYNC_TOOLS:
            self.send_json(410, {"ok": False, "error": "同步处理接口已停用，请使用异步任务接口 /api/jobs"})
            return
        try:
            payload = self.read_json()
            if path == "/api/generate":
                self.send_json(200, generate(payload))
            elif path == "/api/tools/image":
                self.send_json(200, process_image(payload))
            else:
                self.send_json(200, process_video(payload))
        except ProviderError as error:
            self.send_json(error.status, {"ok": False, "error": str(error)})
        except (ValueError, json.JSONDecodeError) as error:
            self.send_json(400, {"ok": False, "error": str(error)})
        except Exception as error:
            self.send_json(500, {"ok": False, "error": f"服务异常：{error}"})

    def handle_asset_upload(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0 or length > MAX_BODY:
            self.send_json(413, {"ok": False, "error": "文件过大"})
            return
        form = cgi.FieldStorage(
            fp=self.rfile,
            headers=self.headers,
            environ={"REQUEST_METHOD": "POST", "CONTENT_TYPE": self.headers.get("Content-Type", "")},
        )
        item = form["file"] if "file" in form else None
        if item is None or not getattr(item, "file", None):
            self.send_json(400, {"ok": False, "error": "缺少文件"})
            return
        mime = str(getattr(item, "type", "") or "application/octet-stream")
        allowed = {
            "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
            "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
            "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/ogg": ".ogg", "audio/mp4": ".m4a",
        }
        extension = allowed.get(mime)
        if not extension:
            self.send_json(415, {"ok": False, "error": "不支持的文件类型"})
            return
        filename = f"{uuid.uuid4().hex}{extension}"
        target = ASSET_DIR / filename
        remaining = length
        with target.open("wb") as output:
            while remaining > 0:
                chunk = item.file.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                output.write(chunk)
                remaining -= len(chunk)
        display_name = pathlib.Path(item.filename or filename).name
        save_asset_metadata(filename, display_name=display_name, mime=mime, size=target.stat().st_size)
        self.send_json(200, {"ok": True, "url": f"/assets/{filename}", "name": filename, "displayName": display_name, "mime": mime, "size": target.stat().st_size})

    def log_message(self, format, *args):
        print(f"[{self.log_date_time_string()}] {self.address_string()} {format % args}")


def archive_project_version(project_id, target, replacement):
    if not target.is_file():
        return
    try:
        previous = target.read_bytes()
        if previous == replacement:
            return
        folder = VERSION_DIR / project_id
        folder.mkdir(parents=True, exist_ok=True)
        existing = sorted(folder.glob("*.json"), key=lambda item: item.stat().st_mtime, reverse=True)
        if existing and time.time() - existing[0].stat().st_mtime < 30:
            return
        value = json.loads(previous)
        value["versionCreatedAt"] = time.time()
        version_id = f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"
        version = folder / f"{version_id}.json"
        version.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), "utf-8")
        os.chmod(version, 0o600)
        for old in existing[29:]:
            old.unlink(missing_ok=True)
    except (OSError, json.JSONDecodeError):
        return


def persist_job(job):
    with database_connection() as connection:
        connection.execute(
            """
            INSERT OR REPLACE INTO jobs(
                id, kind, status, progress, created_at, started_at, finished_at,
                payload_json, result_json, error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                job["id"], job["kind"], job["status"], int(job.get("progress") or 0),
                float(job["createdAt"]), job.get("startedAt"), job.get("finishedAt"),
                json.dumps(job.get("payload") or {}, ensure_ascii=False),
                json.dumps(job.get("result"), ensure_ascii=False) if job.get("result") is not None else None,
                str(job.get("error") or ""),
            ),
        )


def job_from_row(row):
    if not row:
        return None
    return {
        "id": row["id"],
        "kind": row["kind"],
        "status": row["status"],
        "progress": row["progress"],
        "createdAt": row["created_at"],
        "startedAt": row["started_at"],
        "finishedAt": row["finished_at"],
        "payload": json.loads(row["payload_json"] or "{}"),
        "result": json.loads(row["result_json"]) if row["result_json"] else None,
        "error": row["error"] or "",
        "process": None,
    }


def load_persisted_job(job_id):
    with database_connection() as connection:
        row = connection.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return job_from_row(row)


def restore_jobs():
    with database_connection() as connection:
        rows = connection.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 500").fetchall()
    resumable = []
    with JOBS_LOCK:
        for row in rows:
            job = job_from_row(row)
            if job["status"] in ("queued", "running"):
                job["status"] = "queued"
                job["progress"] = 0
                job["startedAt"] = None
                job["finishedAt"] = None
                job["error"] = ""
                resumable.append(job["id"])
            JOBS[job["id"]] = job
    for job_id in resumable:
        persist_job(JOBS[job_id])
        JOBS[job_id]["future"] = JOB_EXECUTOR.submit(run_job, job_id)


def public_job(job):
    if not job:
        return None
    return {key: value for key, value in job.items() if key not in ("process", "future", "payload")}


def start_job(kind, payload):
    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "kind": kind,
        "status": "queued",
        "progress": 0,
        "createdAt": time.time(),
        "payload": payload,
        "result": None,
        "error": "",
        "process": None,
    }
    with JOBS_LOCK:
        active_jobs = sum(item.get("status") in ("queued", "running") for item in JOBS.values())
        if active_jobs >= MAX_PENDING_JOBS:
            raise ProviderError("任务队列已满，请等待当前任务完成后重试", 429)
        if len(JOBS) >= 500:
            finished = sorted(
                (item for item in JOBS.values() if item["status"] not in ("queued", "running")),
                key=lambda item: item.get("finishedAt", item["createdAt"]),
            )
            for old in finished[:max(1, len(JOBS) - 450)]:
                JOBS.pop(old["id"], None)
        JOBS[job_id] = job
    persist_job(job)
    job["future"] = JOB_EXECUTOR.submit(run_job, job_id)
    return job


def run_job(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job["status"] == "cancelled":
            return
        job["status"] = "running"
        job["startedAt"] = time.time()
        job["progress"] = 5
        kind = job["kind"]
        payload = job["payload"]
        persist_job(job)
    try:
        if kind == "generate":
            result = generate(payload)
        elif kind == "image":
            result = process_image(payload)
        else:
            result = process_video(payload, job)
        with JOBS_LOCK:
            if job["status"] != "cancelled":
                job["result"] = result
                job["status"] = "success"
                job["progress"] = 100
                job["finishedAt"] = time.time()
                persist_job(job)
    except ProviderError as error:
        with JOBS_LOCK:
            if job["status"] != "cancelled":
                job["status"] = "failed"
                job["error"] = str(error)
                job["finishedAt"] = time.time()
                persist_job(job)
    except Exception as error:
        with JOBS_LOCK:
            if job["status"] != "cancelled":
                job["status"] = "failed"
                job["error"] = f"服务异常：{error}"
                job["finishedAt"] = time.time()
                persist_job(job)
    finally:
        with JOBS_LOCK:
            job["process"] = None
            persist_job(job)


class ProviderError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def request_json(url, body, api_key, timeout=300):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=data, method="POST")
    request.add_header("Content-Type", "application/json")
    request.add_header("Accept", "application/json")
    request.add_header("User-Agent", "OpenCanvasStudio/0.1")
    if api_key:
        request.add_header("Authorization", f"Bearer {api_key}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        try:
            message = json.loads(detail).get("error", {}).get("message") or detail
        except Exception:
            message = detail
        raise ProviderError(f"供应商返回 {error.code}：{message[:300]}", error.code)
    except urllib.error.URLError as error:
        raise ProviderError(f"无法连接供应商：{error.reason}")


def request_json_get(url, api_key, timeout=20):
    request = urllib.request.Request(url, method="GET")
    request.add_header("Accept", "application/json")
    request.add_header("User-Agent", "OpenCanvasStudio/0.1")
    if api_key:
        request.add_header("Authorization", f"Bearer {api_key}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise ProviderError(f"连接测试返回 {error.code}：{detail[:240]}", error.code)
    except urllib.error.URLError as error:
        raise ProviderError(f"无法连接供应商：{error.reason}")


def versioned_base_url(base_url):
    return base_url if base_url.rstrip("/").endswith("/v1") else f"{base_url.rstrip('/')}/v1"


def provider_api_base(provider_id, base_url):
    if provider_id in ("agnes", "apimart"):
        return versioned_base_url(base_url)
    return base_url.rstrip("/")


def provider_model(provider_id, kind, model):
    value = str(model or "").strip()
    if provider_id == "agnes":
        if kind != "text":
            raise ProviderError("Agnes AI 当前仅支持文本生成，请改用 AI 文本节点", 400)
        return "agnes-2.0-flash"
    return value


def extract_completion_text(result):
    if not isinstance(result, dict):
        return ""
    choices = result.get("choices")
    if isinstance(choices, list) and choices:
        message = choices[0].get("message") if isinstance(choices[0], dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str):
            return content.strip()
        if isinstance(content, list):
            parts = [item.get("text") for item in content if isinstance(item, dict) and isinstance(item.get("text"), str)]
            return "\n".join(part.strip() for part in parts if part.strip())
        if isinstance(choices[0], dict) and isinstance(choices[0].get("text"), str):
            return choices[0]["text"].strip()
    for key in ("text", "output_text", "output"):
        if isinstance(result.get(key), str):
            return result[key].strip()
    return ""


def test_provider(provider_id, overrides=None):
    provider = load_providers().get(provider_id, {})
    overrides = overrides if isinstance(overrides, dict) else {}
    api_key = str(overrides.get("apiKey") or provider.get("apiKey") or "").strip()
    base_url = normalize_base_url(overrides.get("apiUrl") or provider.get("apiUrl"), "https://api.openai.com/v1")
    if not api_key:
        raise ProviderError("请先填写 API Key", 400)
    parsed = urllib.parse.urlparse(base_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ProviderError("API 地址无效", 400)
    try:
        result = request_json_get(f"{base_url}/models", api_key)
        models = result.get("data") if isinstance(result, dict) else None
        return {"ok": True, "message": "连接成功", "modelCount": len(models) if isinstance(models, list) else None}
    except ProviderError:
        if provider_id != "agnes":
            raise

    result = request_json(
        f"{versioned_base_url(base_url)}/chat/completions",
        {
            "model": "agnes-2.0-flash",
            "messages": [{"role": "user", "content": "你好"}],
            "max_tokens": 1,
        },
        api_key,
        timeout=30,
    )
    choices = result.get("choices") if isinstance(result, dict) else None
    if not isinstance(choices, list):
        raise ProviderError("Agnes 接口已响应，但返回格式无法识别")
    return {
        "ok": True,
        "message": "连接成功 · Agnes 2.0 Flash",
        "modelCount": None,
        "probe": "completion",
    }


def normalize_base_url(value, default):
    return (str(value or default).strip().rstrip("/"))


def encryption_key():
    from cryptography.fernet import Fernet
    if SECRET_FILE.exists():
        raw = SECRET_FILE.read_bytes().strip()
    else:
        raw = secrets.token_bytes(32)
        SECRET_FILE.write_bytes(raw)
        os.chmod(SECRET_FILE, 0o600)
    import base64 as base64_module
    return Fernet(base64_module.urlsafe_b64encode(hashlib.sha256(raw).digest()))


def load_providers():
    if not PROVIDER_FILE.exists():
        return {}
    try:
        data = encryption_key().decrypt(PROVIDER_FILE.read_bytes())
        value = json.loads(data.decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def save_providers(providers):
    payload = json.dumps(providers, ensure_ascii=False).encode("utf-8")
    PROVIDER_FILE.write_bytes(encryption_key().encrypt(payload))
    os.chmod(PROVIDER_FILE, 0o600)


def generate(payload):
    kind = str(payload.get("kind") or "").strip()
    model = str(payload.get("model") or "").strip()
    prompt = str(payload.get("prompt") or "").strip()
    inputs = payload.get("inputs") if isinstance(payload.get("inputs"), list) else []
    provider_id = str(payload.get("provider") or "openai").strip()
    provider = load_providers().get(provider_id, {})
    api_key = str(provider.get("apiKey") or payload.get("apiKey") or "").strip()
    base_url = normalize_base_url(provider.get("apiUrl") or payload.get("apiUrl"), "https://api.openai.com/v1")
    if not prompt:
        raise ProviderError("请先填写提示词", 400)
    if not api_key:
        raise ProviderError("该供应商尚未配置 API Key", 400)
    context = "\n\n".join(str(item) for item in inputs if str(item).strip())
    full_prompt = f"{context}\n\n{prompt}".strip() if context else prompt
    api_base = provider_api_base(provider_id, base_url)
    model = provider_model(provider_id, kind, model)

    if kind == "text":
        result = request_json(
            f"{api_base}/chat/completions",
            {"model": model, "messages": [{"role": "user", "content": full_prompt}]},
            api_key,
        )
        text = extract_completion_text(result)
        if not text:
            raise ProviderError("供应商未返回文本结果")
        return {"ok": True, "text": text}

    if kind == "image":
        size = str(payload.get("size") or "1024x1024").strip()
        if not size.replace("x", "").isdigit() or "x" not in size or len(size) > 12:
            raise ProviderError("图片尺寸格式无效", 400)
        quality = str(payload.get("quality") or "auto").strip()
        count = max(1, min(int(payload.get("count") or 1), 8))
        request_body = {"model": model, "prompt": full_prompt, "size": size, "n": count}
        if quality and quality != "auto":
            request_body["quality"] = quality
        result = request_json(
            f"{api_base}/images/generations",
            request_body,
            api_key,
        )
        urls = []
        for item in result.get("data") or []:
            url = item.get("url")
            if not url and item.get("b64_json"):
                url = f"data:image/png;base64,{item['b64_json']}"
            if url:
                urls.append(url)
        if not urls:
            raise ProviderError("供应商未返回图片结果")
        return {"ok": True, "url": urls[0], "urls": urls, "size": size}

    if kind == "video":
        raise ProviderError("当前供应商未配置视频适配器；将在视频模型清单中继续接入", 501)

    raise ProviderError("不支持的生成类型", 400)


def decode_image_source(value):
    source = str(value or "")
    if source.startswith("data:image/") and "," in source:
        header, encoded = source.split(",", 1)
        return header, base64.b64decode(encoded)
    if source.startswith("/assets/"):
        target = (ASSET_DIR / source.removeprefix("/assets/")).resolve()
        if ASSET_DIR not in target.parents or not target.is_file():
            raise ProviderError("图片资产不存在", 404)
        return "asset", target.read_bytes()
    raise ProviderError("请选择本地图片后再处理", 400)


def process_image(payload):
    try:
        from PIL import Image, ImageEnhance, ImageFilter, ImageOps
    except ImportError:
        raise ProviderError("服务器未安装 Pillow", 503)
    operation = str(payload.get("operation") or "")
    if operation == "collage":
        sources = payload.get("images") or []
        if not isinstance(sources, list) or not (2 <= len(sources) <= 24):
            raise ProviderError("拼图需要连接 2 到 24 张图片", 400)
        images = []
        for source in sources:
            _, item_raw = decode_image_source(source)
            item = Image.open(io.BytesIO(item_raw)).convert("RGBA")
            item.thumbnail((640, 640), Image.Resampling.LANCZOS)
            images.append(item)
        columns = max(1, min(int(payload.get("columns") or 2), 6, len(images)))
        rows = (len(images) + columns - 1) // columns
        gap = max(0, min(int(payload.get("gap") or 16), 96))
        cell_width = max(item.width for item in images)
        cell_height = max(item.height for item in images)
        width = columns * cell_width + (columns + 1) * gap
        height = rows * cell_height + (rows + 1) * gap
        if width * height > 25_000_000:
            raise ProviderError("拼图尺寸过大", 400)
        try:
            image = Image.new("RGBA", (width, height), str(payload.get("background") or "#ffffff"))
        except ValueError:
            image = Image.new("RGBA", (width, height), "#ffffff")
        for index, item in enumerate(images):
            column, row = index % columns, index // columns
            x = gap + column * cell_width + (cell_width - item.width) // 2
            y = gap + row * cell_height + (cell_height - item.height) // 2
            image.alpha_composite(item, (x, y))
    else:
        _, raw = decode_image_source(payload.get("image"))
        image = Image.open(io.BytesIO(raw)).convert("RGBA")
    if image.width * image.height > 25_000_000:
        raise ProviderError("图片像素过大", 400)

    if operation == "collage":
        pass
    elif operation == "upscale":
        scale = max(2, min(int(payload.get("scale") or 2), 4))
        image = image.resize((image.width * scale, image.height * scale), Image.Resampling.LANCZOS)
        image = image.filter(ImageFilter.UnsharpMask(radius=1.2, percent=110, threshold=3))
    elif operation == "remove-background":
        try:
            from rembg import remove
        except ImportError:
            raise ProviderError("服务器尚未安装 rembg，暂时只能使用高清放大", 503)
        image = remove(image)
    elif operation == "edit":
        image = ImageOps.exif_transpose(image)
        aspect = str(payload.get("cropAspect") or "original")
        if aspect != "original":
            try:
                ratio_width, ratio_height = [max(1, float(item)) for item in aspect.split(":", 1)]
            except (ValueError, TypeError):
                raise ProviderError("裁剪比例无效", 400)
            target_ratio = ratio_width / ratio_height
            current_ratio = image.width / image.height
            if current_ratio > target_ratio:
                crop_width = max(1, round(image.height * target_ratio))
                left = (image.width - crop_width) // 2
                image = image.crop((left, 0, left + crop_width, image.height))
            elif current_ratio < target_ratio:
                crop_height = max(1, round(image.width / target_ratio))
                top = (image.height - crop_height) // 2
                image = image.crop((0, top, image.width, top + crop_height))
        rotate = int(payload.get("rotate") or 0) % 360
        if rotate not in (0, 90, 180, 270):
            raise ProviderError("旋转角度无效", 400)
        if rotate:
            image = image.rotate(-rotate, expand=True)
        flip = str(payload.get("flip") or "none")
        if flip == "horizontal":
            image = ImageOps.mirror(image)
        elif flip == "vertical":
            image = ImageOps.flip(image)
        elif flip != "none":
            raise ProviderError("镜像参数无效", 400)
        brightness = max(.2, min(float(payload.get("brightness") or 1), 2))
        contrast = max(.2, min(float(payload.get("contrast") or 1), 2))
        saturation = max(0, min(float(payload.get("saturation") or 1), 2))
        image = ImageEnhance.Brightness(image).enhance(brightness)
        image = ImageEnhance.Contrast(image).enhance(contrast)
        image = ImageEnhance.Color(image).enhance(saturation)
    else:
        raise ProviderError("未知图片处理操作", 400)

    filename = f"{uuid.uuid4().hex}.png"
    target = ASSET_DIR / filename
    image.save(target, format="PNG", optimize=True)
    save_asset_metadata(filename, display_name=f"生成图片-{filename[:8]}.png", mime="image/png", size=target.stat().st_size)
    return {"ok": True, "url": f"/assets/{filename}", "width": image.width, "height": image.height}


def resolve_asset(value, media="video"):
    source = str(value or "")
    if not source.startswith("/assets/"):
        raise ProviderError(f"请先上传本地{media}素材", 400)
    target = (ASSET_DIR / source.removeprefix("/assets/")).resolve()
    if ASSET_DIR not in target.parents or not target.is_file():
        raise ProviderError("素材文件不存在", 404)
    return target


def ffmpeg_executable():
    configured = os.environ.get("OCS_FFMPEG", "").strip()
    if configured and pathlib.Path(configured).is_file():
        return configured
    system = shutil.which("ffmpeg")
    if system:
        return system
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        raise ProviderError("服务器尚未安装 FFmpeg", 503)


def run_ffmpeg(arguments, job=None):
    command = [ffmpeg_executable(), "-hide_banner", "-loglevel", "error", "-y", *arguments]
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if job is not None:
        with JOBS_LOCK:
            if job["status"] == "cancelled":
                process.terminate()
            job["process"] = process
            job["progress"] = 25
            persist_job(job)
    try:
        _, stderr = process.communicate(timeout=900)
    except subprocess.TimeoutExpired:
        process.kill()
        process.communicate()
        raise ProviderError("FFmpeg 处理超时")
    if job is not None and job["status"] == "cancelled":
        raise ProviderError("任务已取消", 409)
    if process.returncode != 0:
        raise ProviderError(f"FFmpeg 处理失败：{stderr[-500:]}")
    if job is not None:
        with JOBS_LOCK:
            job["progress"] = 90
            persist_job(job)


def process_video(payload, job=None):
    operation = str(payload.get("operation") or "")
    output_id = uuid.uuid4().hex
    target = None
    try:
        if operation == "slideshow":
            sources = payload.get("images") or []
            if not isinstance(sources, list) or not (2 <= len(sources) <= 60):
                raise ProviderError("图转视频需要连接 2 到 60 张图片", 400)
            images = [resolve_asset(value, "图片") for value in sources]
            duration = max(0.25, min(float(payload.get("duration") or 2), 30))
            width = max(320, min(int(payload.get("width") or 1280), 3840))
            height = max(240, min(int(payload.get("height") or 720), 2160))
            audio_value = str(payload.get("audio") or "")
            audio = resolve_asset(audio_value, "音频") if audio_value else None
            target = ASSET_DIR / f"{output_id}.mp4"
            with tempfile.TemporaryDirectory() as temporary:
                concat_file = pathlib.Path(temporary) / "images.txt"
                lines = []
                for image in images:
                    escaped = str(image).replace("'", "'\\''")
                    lines.extend([f"file '{escaped}'", f"duration {duration}"])
                escaped_last = str(images[-1]).replace("'", "'\\''")
                lines.append(f"file '{escaped_last}'")
                concat_file.write_text("\n".join(lines), "utf-8")
                arguments = ["-f", "concat", "-safe", "0", "-i", str(concat_file)]
                if audio:
                    arguments.extend(["-i", str(audio)])
                arguments.extend([
                    "-vf", f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,format=yuv420p",
                    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart",
                ])
                if audio:
                    arguments.extend(["-c:a", "aac", "-b:a", "192k", "-shortest"])
                arguments.append(str(target))
                run_ffmpeg(arguments, job)
            mime = "video/mp4"
        else:
            source = resolve_asset(payload.get("video"))
        if operation == "compress":
            target = ASSET_DIR / f"{output_id}.mp4"
            run_ffmpeg(["-i", str(source), "-c:v", "libx264", "-preset", "medium", "-crf", "25", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(target)], job)
            mime = "video/mp4"
        elif operation == "extract-audio":
            target = ASSET_DIR / f"{output_id}.mp3"
            run_ffmpeg(["-i", str(source), "-vn", "-c:a", "libmp3lame", "-q:a", "2", str(target)], job)
            mime = "audio/mpeg"
        elif operation == "thumbnail":
            target = ASSET_DIR / f"{output_id}.jpg"
            seconds = max(0.0, float(payload.get("seconds") or 0))
            run_ffmpeg(["-ss", str(seconds), "-i", str(source), "-frames:v", "1", "-q:v", "2", str(target)], job)
            mime = "image/jpeg"
        elif operation != "slideshow":
            raise ProviderError("未知视频处理操作", 400)
    except Exception:
        if target and target.is_file():
            target.unlink()
        raise
    labels = {"compress": "压缩视频", "extract-audio": "提取音频", "thumbnail": "视频封面", "slideshow": "图转视频"}
    save_asset_metadata(target.name, display_name=f"{labels.get(operation, '处理结果')}-{target.name[:8]}{target.suffix}", mime=mime, size=target.stat().st_size)
    return {"ok": True, "url": f"/assets/{target.name}", "mime": mime, "size": target.stat().st_size}


if __name__ == "__main__":
    mimetypes.add_type("text/javascript", ".js")
    init_database()
    restore_jobs()
    if not ADMIN_PASSWORD and HOST not in ("127.0.0.1", "localhost", "::1"):
        print("WARNING: OCS_ADMIN_PASSWORD is empty while the service is exposed beyond localhost.")
    print(f"Open Canvas Studio: http://{HOST}:{PORT}/")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
