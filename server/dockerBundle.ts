import JSZip from 'jszip';
import type { DockerBundleFile } from '../src/types.ts';

export function buildDockerBundleFiles(): DockerBundleFile[] {
  const dockerCompose = `services:
  nginx:
    image: nginx:1.27-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx/igrovoikompas.conf:/etc/nginx/conf.d/default.conf:ro
    depends_on:
      - frontend
      - api

  frontend:
    build:
      context: ./frontend
      args:
        VITE_BASE_PATH: /twitch/
    restart: unless-stopped

  api:
    build: ./api
    restart: unless-stopped
    env_file:
      - .env
      - ./secrets/admin.env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      STORAGE_BACKEND: \${STORAGE_BACKEND:-local}
      STORAGE_DIR: /data/videos
      RETENTION_DAYS: \${RETENTION_DAYS:-20}
      YOUTUBE_DEFAULT_PRIVACY: \${YOUTUBE_DEFAULT_PRIVACY:-unlisted}
      YOUTUBE_CREDENTIALS_FILE: /run/secrets/youtube_client_secret.json
    volumes:
      - video_storage:/data/videos
      - ./secrets/admin.env:/run/secrets/admin.env:ro
      - ./secrets/youtube_client_secret.json:/run/secrets/youtube_client_secret.json:ro
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_started

  worker-discovery:
    build: ./workers
    command: celery -A celery_app worker -Q discovery -l info --concurrency=2
    restart: unless-stopped
    env_file:
      - .env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      STORAGE_DIR: /data/videos
    volumes:
      - video_storage:/data/videos
    depends_on:
      - redis
      - postgres

  worker-download:
    build: ./workers
    command: celery -A celery_app worker -Q download -l info --concurrency=2
    restart: unless-stopped
    env_file:
      - .env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      STORAGE_BACKEND: \${STORAGE_BACKEND:-local}
      STORAGE_DIR: /data/videos
      RETENTION_DAYS: \${RETENTION_DAYS:-20}
      DOWNLOAD_QUALITY: \${DOWNLOAD_QUALITY:-best}
    volumes:
      - video_storage:/data/videos
    depends_on:
      - redis
      - postgres

  worker-ai:
    build: ./workers
    profiles: ["ai"]
    command: celery -A celery_app worker -Q ai -l info --concurrency=1
    restart: unless-stopped
    env_file:
      - .env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      STORAGE_DIR: /data/videos
    volumes:
      - video_storage:/data/videos
    depends_on:
      - redis
      - postgres

  worker-upload:
    build: ./workers
    command: celery -A celery_app worker -Q upload -l info --concurrency=1
    restart: unless-stopped
    env_file:
      - .env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      STORAGE_BACKEND: \${STORAGE_BACKEND:-local}
      STORAGE_DIR: /data/videos
      YOUTUBE_DEFAULT_PRIVACY: \${YOUTUBE_DEFAULT_PRIVACY:-unlisted}
      YOUTUBE_CREDENTIALS_FILE: /run/secrets/youtube_client_secret.json
    volumes:
      - video_storage:/data/videos
      - ./secrets/youtube_client_secret.json:/run/secrets/youtube_client_secret.json:ro
    depends_on:
      - redis
      - postgres

  celery-beat:
    build: ./workers
    command: celery -A celery_app beat -l info
    restart: unless-stopped
    env_file:
      - .env
    environment:
      DATABASE_URL: postgresql+psycopg2://\${POSTGRES_USER}:\${POSTGRES_PASSWORD}@postgres:5432/\${POSTGRES_DB}
      REDIS_URL: redis://redis:6379/0
      RETENTION_DAYS: \${RETENTION_DAYS:-20}
    depends_on:
      - redis
      - postgres

  redis:
    image: redis:7.4-alpine
    restart: unless-stopped
    volumes:
      - redis_data:/data

  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: \${POSTGRES_USER}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
      POSTGRES_DB: \${POSTGRES_DB}
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${POSTGRES_USER} -d \${POSTGRES_DB}"]
      interval: 10s
      timeout: 5s
      retries: 5

  flower:
    build: ./workers
    profiles: ["monitoring"]
    command: celery -A celery_app flower --port=5555 --url_prefix=twitch/flower
    restart: unless-stopped
    environment:
      REDIS_URL: redis://redis:6379/0
    depends_on:
      - redis

volumes:
  postgres_data:
  redis_data:
  video_storage:
`;

  const nginxConf = `server {
    listen 80;
    server_name igrovoikompas.ru www.igrovoikompas.ru;

    # Блокировка доступа к скрытым файлам, .env и секретам
    location ~ /\\. {
        deny all;
        return 404;
    }

    location ~ ^/(secrets|config|data)/ {
        deny all;
        return 404;
    }

    # Админ-панель SPA по пути /twitch/
    location = /twitch {
        return 301 /twitch/;
    }

    location /twitch/api/ {
        rewrite ^/twitch/api/(.*)$ /api/$1 break;
        proxy_pass http://api:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 30s;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        client_max_body_size 100M;
    }

    location /twitch/flower/ {
        proxy_pass http://flower:5555/twitch/flower/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }

    location /twitch/ {
        rewrite ^/twitch/(.*)$ /$1 break;
        proxy_pass http://frontend:80;
        proxy_set_header Host $host;
        proxy_intercept_errors on;
        error_page 404 = /twitch/index.html;
    }
}
`;

  const envExample = `# База данных PostgreSQL
POSTGRES_USER=twitch_parser
POSTGRES_PASSWORD=CHANGE_ME_STRONG_DB_PASSWORD
POSTGRES_DB=twitch_parser

# Подпись JWT / сессий (сгенерируйте случайную 64-символьную строку)
SESSION_SECRET=CHANGE_ME_RANDOM_HEX_SECRET

# Хранилище и автоочистка
STORAGE_BACKEND=local
RETENTION_DAYS=20
# Для S3 (опционально при STORAGE_BACKEND=s3):
S3_BUCKET=
S3_ENDPOINT=
S3_REGION=ru-central1
S3_FORCE_PATH_STYLE=true
S3_ACCESS_KEY=
S3_SECRET_KEY=

# YouTube Data API v3 (OAuth 2.0) — или положите JSON в ./secrets/youtube_client_secret.json
YOUTUBE_CLIENT_ID=
YOUTUBE_CLIENT_SECRET=
YOUTUBE_REDIRECT_URI=https://igrovoikompas.ru/twitch/api/youtube/oauth/callback
YOUTUBE_DEFAULT_PRIVACY=unlisted

# Опциональный AI-модуль (профиль Docker Compose: ai)
GEMINI_API_KEY=
`;

  const adminSecretsExample = `# Приватный файл учётных данных администратора (права chmod 600, вне публичного доступа)
# Сгенерируйте через ./scripts/setup_admin.sh
ADMIN_USERNAME=admin
ADMIN_PASSWORD_SALT=
ADMIN_PASSWORD_HASH=
`;

  const setupAdminScript = `#!/usr/bin/env bash
set -euo pipefail

mkdir -p ./secrets
read -rp "Логин администратора: " ADMIN_USER
read -rsp "Пароль администратора (минимум 8 символов): " ADMIN_PASS
echo

if [ \${#ADMIN_PASS} -lt 8 ]; then
  echo "Ошибка: пароль должен содержать не менее 8 символов."
  exit 1
fi

python3 - "$ADMIN_USER" "$ADMIN_PASS" <<'PY'
import hashlib, os, sys
username = sys.argv[1].strip()
password = sys.argv[2]
salt = os.urandom(16).hex()
dk = hashlib.scrypt(password.encode("utf-8"), salt=salt.encode("utf-8"), n=16384, r=8, p=1, dklen=64).hex()
with open("./secrets/admin.env", "w", encoding="utf-8") as f:
    f.write(f"ADMIN_USERNAME={username}\\n")
    f.write(f"ADMIN_PASSWORD_SALT={salt}\\n")
    f.write(f"ADMIN_PASSWORD_HASH={dk}\\n")
os.chmod("./secrets/admin.env", 0o600)
print("Файл ./secrets/admin.env создан с правами 0600.")
PY
`;

  const apiRequirements = `fastapi==0.115.6
uvicorn[standard]==0.34.0
sqlalchemy==2.0.36
psycopg2-binary==2.9.10
pydantic==2.10.4
celery==5.4.0
redis==5.2.1
pyjwt==2.10.1
`;

  const apiModels = `from datetime import datetime, timezone
from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, BigInteger, String, Text, JSON
from sqlalchemy.orm import declarative_base, relationship

Base = declarative_base()


def utcnow():
    return datetime.now(timezone.utc)


class Channel(Base):
    __tablename__ = "channels"

    id = Column(Integer, primary_key=True)
    twitch_url = Column(String(512), unique=True, nullable=False)
    name = Column(String(128), nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    poll_interval_minutes = Column(Integer, default=15, nullable=False)
    auto_upload = Column(Boolean, default=True, nullable=False)
    ai_clipping_enabled = Column(Boolean, nullable=True)
    last_polled_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)

    videos = relationship("Video", back_populates="channel")


class Video(Base):
    __tablename__ = "videos"

    id = Column(Integer, primary_key=True)
    channel_id = Column(Integer, ForeignKey("channels.id", ondelete="SET NULL"), nullable=True)
    source_url = Column(String(512), nullable=False)
    twitch_video_id = Column(String(128), unique=True, nullable=False)
    title = Column(String(256), nullable=False)
    duration_seconds = Column(Integer, default=0, nullable=False)
    status = Column(String(32), default="discovered", nullable=False, index=True)
    local_path = Column(String(512), nullable=True)
    file_size_bytes = Column(BigInteger, default=0, nullable=False)
    local_file_status = Column(String(16), default="none", nullable=False)
    downloaded_at = Column(DateTime(timezone=True), nullable=True)
    retention_expires_at = Column(DateTime(timezone=True), nullable=True)
    local_file_deleted_at = Column(DateTime(timezone=True), nullable=True)
    youtube_video_id = Column(String(64), nullable=True)
    youtube_privacy = Column(String(16), default="unlisted", nullable=False)
    error_message = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at = Column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    channel = relationship("Channel", back_populates="videos")


class UploadJob(Base):
    __tablename__ = "upload_jobs"

    id = Column(Integer, primary_key=True)
    video_id = Column(Integer, ForeignKey("videos.id", ondelete="CASCADE"), nullable=False)
    youtube_channel_id = Column(String(128), nullable=False)
    status = Column(String(32), default="queued", nullable=False)
    quota_consumed = Column(Integer, default=0, nullable=False)
    retry_count = Column(Integer, default=0, nullable=False)
    scheduled_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)
    completed_at = Column(DateTime(timezone=True), nullable=True)


class Settings(Base):
    __tablename__ = "settings"

    key = Column(String(64), primary_key=True)
    value = Column(JSON, nullable=False)
`;

  const apiMain = `import hashlib
import hmac
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import jwt
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from models import Base, Channel, Settings, UploadJob, Video

DATABASE_URL = os.environ["DATABASE_URL"]
STORAGE_DIR = Path(os.getenv("STORAGE_DIR", "/data/videos")).resolve()
SESSION_SECRET = os.getenv("SESSION_SECRET", os.urandom(32).hex())

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
Base.metadata.create_all(bind=engine)

app = FastAPI(title="Twitch -> YouTube Parser API")


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def verify_admin_credentials(username: str, password: str) -> bool:
    expected_user = os.getenv("ADMIN_USERNAME", "").strip()
    expected_hash = os.getenv("ADMIN_PASSWORD_HASH", "").strip()
    expected_salt = os.getenv("ADMIN_PASSWORD_SALT", "").strip()
    expected_plain = os.getenv("ADMIN_PASSWORD", "").strip()

    if not expected_user or not hmac.compare_digest(username.strip(), expected_user):
        return False

    if expected_hash and expected_salt:
        dk = hashlib.scrypt(
            password.encode("utf-8"),
            salt=expected_salt.encode("utf-8"),
            n=16384,
            r=8,
            p=1,
            dklen=64,
        ).hex()
        return hmac.compare_digest(dk, expected_hash)

    if expected_plain:
        return hmac.compare_digest(password, expected_plain)

    return False


def require_admin(authorization: Optional[str] = Header(default=None)):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Unauthorized")
    token = authorization.split(" ", 1)[1].strip()
    try:
        payload = jwt.decode(token, SESSION_SECRET, algorithms=["HS256"])
        return payload["sub"]
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail="Invalid token") from exc


class LoginPayload(BaseModel):
    username: str
    password: str


class ChannelCreate(BaseModel):
    twitch_url: str
    name: str
    poll_interval_minutes: int = 15
    auto_upload: bool = True
    ai_clipping_enabled: Optional[bool] = None


@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.post("/api/auth/login")
def login(body: LoginPayload):
    if not verify_admin_credentials(body.username, body.password):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    exp = datetime.now(timezone.utc) + timedelta(hours=12)
    token = jwt.encode({"sub": body.username, "exp": exp}, SESSION_SECRET, algorithm="HS256")
    return {"token": token, "username": body.username}


@app.get("/api/channels")
def list_channels(db: Session = Depends(get_db), _: str = Depends(require_admin)):
    return db.query(Channel).order_by(Channel.created_at.desc()).all()


@app.post("/api/channels")
def create_channel(body: ChannelCreate, db: Session = Depends(get_db), _: str = Depends(require_admin)):
    channel = Channel(**body.model_dump())
    db.add(channel)
    db.commit()
    db.refresh(channel)
    return channel


@app.get("/api/videos")
def list_videos(db: Session = Depends(get_db), _: str = Depends(require_admin)):
    return db.query(Video).order_by(Video.updated_at.desc()).all()


@app.delete("/api/videos/{video_id}/local-file")
def delete_local_video_file(video_id: int, db: Session = Depends(get_db), _: str = Depends(require_admin)):
    video = db.query(Video).filter(Video.id == video_id).first()
    if not video:
        raise HTTPException(status_code=404, detail="Video not found")
    if video.local_path:
        candidate = (STORAGE_DIR / video.local_path).resolve()
        if str(candidate).startswith(str(STORAGE_DIR) + os.sep) and candidate.exists():
            candidate.unlink()
    video.local_path = None
    video.local_file_status = "deleted"
    video.local_file_deleted_at = datetime.now(timezone.utc)
    db.commit()
    return {"status": "deleted", "video_id": video_id}
`;

  const apiDockerfile = `FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
`;

  const workersRequirements = `celery==5.4.0
redis==5.2.1
sqlalchemy==2.0.36
psycopg2-binary==2.9.10
yt-dlp==2025.1.26
google-api-python-client==2.159.0
google-auth-oauthlib==1.2.1
google-genai==1.5.0
boto3==1.36.0
`;

  const workersStorage = `import os
from pathlib import Path
from typing import Protocol


class StorageBackend(Protocol):
    def save(self, local_file: Path, key: str) -> str: ...
    def delete(self, key: str) -> None: ...


class LocalStorageBackend:
    def __init__(self, base_dir: str):
        self.base_dir = Path(base_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def save(self, local_file: Path, key: str) -> str:
        target = (self.base_dir / key).resolve()
        if not str(target).startswith(str(self.base_dir) + os.sep):
            raise ValueError("Invalid storage key")
        return key

    def delete(self, key: str) -> None:
        target = (self.base_dir / key).resolve()
        if str(target).startswith(str(self.base_dir) + os.sep) and target.exists():
            target.unlink()
`;

  const workersTasks = `import json
import os
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from celery import Celery
from celery.schedules import crontab
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload
from sqlalchemy import create_engine, text

from storage import LocalStorageBackend

REDIS_URL = os.environ["REDIS_URL"]
DATABASE_URL = os.environ["DATABASE_URL"]
STORAGE_DIR = Path(os.getenv("STORAGE_DIR", "/data/videos")).resolve()
ARCHIVE_FILE = STORAGE_DIR / "download-archive.txt"
RETENTION_DAYS = int(os.getenv("RETENTION_DAYS", "20"))
DEFAULT_PRIVACY = os.getenv("YOUTUBE_DEFAULT_PRIVACY", "unlisted")
DOWNLOAD_QUALITY = os.getenv("DOWNLOAD_QUALITY", "best")

QUALITY_FORMAT_MAP = {
    "1080p": "bv*[height<=1080]+ba/b[height<=1080]/best[height<=1080]/bv*+ba/b",
    "720p": "bv*[height<=720]+ba/b[height<=720]/best[height<=720]/bv*+ba/b",
    "480p": "bv*[height<=480]+ba/b[height<=480]/best[height<=480]/bv*+ba/b",
    "360p": "bv*[height<=360]+ba/b[height<=360]/best[height<=360]/bv*+ba/b",
    "best": "bv*+ba/b",
}

app = Celery("twitch_parser", broker=REDIS_URL, backend=REDIS_URL)
app.conf.beat_schedule = {
    "poll-active-channels": {
        "task": "tasks.poll_channels",
        "schedule": crontab(minute="*/15"),
    },
    "cleanup-expired-local-files": {
        "task": "tasks.cleanup_expired_files",
        "schedule": crontab(minute=0, hour="*/6"),
    },
}

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
storage = LocalStorageBackend(str(STORAGE_DIR))


@app.task(queue="discovery")
def poll_channels():
    with engine.connect() as conn:
        channels = conn.execute(
            text("SELECT id, twitch_url FROM channels WHERE is_active = true")
        ).fetchall()
    for ch in channels:
        discover_channel_vods.delay(ch.id, ch.twitch_url)


@app.task(queue="discovery")
def discover_channel_vods(channel_id: int, twitch_url: str):
    cmd = [
        "yt-dlp",
        "--flat-playlist",
        "--dump-single-json",
        "--download-archive",
        str(ARCHIVE_FILE),
        f"{twitch_url.rstrip('/')}/videos",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return {"error": proc.stderr[:500]}
    data = json.loads(proc.stdout or "{}")
    entries = data.get("entries") or []
    return {"discovered": len(entries), "channel_id": channel_id}


@app.task(queue="download")
def download_vod(video_id: int, source_url: str, twitch_video_id: str):
    out_template = str(STORAGE_DIR / f"{twitch_video_id}.%(ext)s")
    fmt = QUALITY_FORMAT_MAP.get(DOWNLOAD_QUALITY, QUALITY_FORMAT_MAP["best"])
    cmd = [
        "yt-dlp",
        "--download-archive",
        str(ARCHIVE_FILE),
        "--merge-output-format",
        "mp4",
        "-f",
        fmt,
        "-o",
        out_template,
        source_url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return {"status": "error", "stderr": proc.stderr[:500]}

    expires_at = datetime.now(timezone.utc) + timedelta(days=RETENTION_DAYS)
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE videos SET status = 'downloaded', local_path = :lp, local_file_status = 'present', "
                "downloaded_at = :now, retention_expires_at = :exp WHERE id = :vid"
            ),
            {"lp": f"{twitch_video_id}.mp4", "now": datetime.now(timezone.utc), "exp": expires_at, "vid": video_id},
        )
    return {"status": "downloaded", "video_id": video_id}


@app.task(queue="ai")
def process_ai_highlights(video_id: int, local_path: str, start_time: str, end_time: str):
    src = (STORAGE_DIR / local_path).resolve()
    dst = (STORAGE_DIR / f"clip_{video_id}.mp4").resolve()
    subprocess.run(
        ["ffmpeg", "-y", "-ss", start_time, "-to", end_time, "-i", str(src), "-c", "copy", str(dst)],
        check=True,
    )
    return {"clip_path": dst.name}


@app.task(queue="upload")
def upload_to_youtube(video_id: int, local_path: str, title: str, description: str, credentials):
    youtube = build("youtube", "v3", credentials=credentials)
    media = MediaFileUpload(str(STORAGE_DIR / local_path), chunksize=8 * 1024 * 1024, resumable=True)
    request = youtube.videos().insert(
        part="snippet,status",
        body={
            "snippet": {"title": title[:100], "description": description, "categoryId": "20"},
            "status": {"privacyStatus": DEFAULT_PRIVACY},
        },
        media_body=media,
    )
    response = None
    while response is None:
        _, response = request.next_chunk()
    return {"youtube_video_id": response["id"], "privacy": DEFAULT_PRIVACY}


@app.task(queue="discovery")
def cleanup_expired_files():
    now = datetime.now(timezone.utc)
    with engine.begin() as conn:
        rows = conn.execute(
            text(
                "SELECT id, local_path FROM videos "
                "WHERE local_file_status = 'present' AND retention_expires_at <= :now"
            ),
            {"now": now},
        ).fetchall()
        for row in rows:
            if row.local_path:
                storage.delete(row.local_path)
            conn.execute(
                text(
                    "UPDATE videos SET local_path = NULL, local_file_status = 'deleted', "
                    "local_file_deleted_at = :now WHERE id = :vid"
                ),
                {"now": now, "vid": row.id},
            )
    return {"deleted_count": len(rows)}
`;

  const workersDockerfile = `FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
`;

  const readmeMd = `# Автономный парсер Twitch -> YouTube (igrovoikompas.ru/twitch/)

## Быстрое развёртывание на сервере

1. Скопируйте \`.env.example\` в \`.env\` и заполните настройки БД, OAuth YouTube и опционально \`GEMINI_API_KEY\`.
2. Создайте закрытый файл учётных данных администратора вне публичного доступа:
   \`\`\`bash
   chmod +x scripts/setup_admin.sh
   ./scripts/setup_admin.sh
   \`\`\`
   Скрипт создаст файл \`./secrets/admin.env\` с правами \`0600\` и солёным \`scrypt\`-хешем пароля.
3. Запустите базовый стек (Nginx + Админка + FastAPI + Postgres + Redis + Discovery/Download/Upload/Cleanup):
   \`\`\`bash
   docker compose up -d --build
   \`\`\`
4. Чтобы включить опциональный модуль AI-нарезки (профиль \`ai\`) и мониторинг Flower (профиль \`monitoring\`):
   \`\`\`bash
   docker compose --profile ai --profile monitoring up -d --build
   \`\`\`
5. Админка будет доступна по адресу: \`http://igrovoikompas.ru/twitch/\`.
   Новые видео загружаются на YouTube со статусом **Unlisted** (доступ по ссылке), а скачанные файлы хранятся 20 дней и могут быть удалены вручную из админки сразу после публикации.
`;

  return [
    {
      path: 'docker-compose.yml',
      language: 'yaml',
      description: 'Оркестрация Nginx, Frontend, FastAPI, Celery-воркеров, Postgres, Redis и профилей ai/monitoring.',
      content: dockerCompose,
    },
    {
      path: 'nginx/igrovoikompas.conf',
      language: 'nginx',
      description: 'Reverse-proxy для http://igrovoikompas.ru/twitch/ с блокировкой скрытых файлов и секретов.',
      content: nginxConf,
    },
    {
      path: '.env.example',
      language: 'dotenv',
      description: 'Шаблон переменных окружения сервера (БД, хранение 20 дней, YouTube OAuth, Gemini).',
      content: envExample,
    },
    {
      path: 'secrets/admin.env.example',
      language: 'dotenv',
      description: 'Шаблон приватного файла учётных данных администратора (chmod 600, вне webroot).',
      content: adminSecretsExample,
    },
    {
      path: 'scripts/setup_admin.sh',
      language: 'bash',
      description: 'Скрипт генерации закрытого файла ./secrets/admin.env с scrypt-хешем пароля.',
      content: setupAdminScript,
    },
    {
      path: 'api/main.py',
      language: 'python',
      description: 'REST API админки на FastAPI с проверкой admin.env и ручным удалением файлов.',
      content: apiMain,
    },
    {
      path: 'api/models.py',
      language: 'python',
      description: 'SQLAlchemy-модели Channel, Video, UploadJob и Settings для PostgreSQL.',
      content: apiModels,
    },
    {
      path: 'api/requirements.txt',
      language: 'text',
      description: 'Python-зависимости сервиса api.',
      content: apiRequirements,
    },
    {
      path: 'api/Dockerfile',
      language: 'dockerfile',
      description: 'Образ Docker для FastAPI.',
      content: apiDockerfile,
    },
    {
      path: 'workers/tasks.py',
      language: 'python',
      description: 'Celery-задачи: yt-dlp polling, скачивание, FFmpeg AI-нарезка, загрузка YouTube (unlisted) и очистка через 20 дней.',
      content: workersTasks,
    },
    {
      path: 'workers/storage.py',
      language: 'python',
      description: 'Абстракция хранилища StorageBackend (локальный volume с заделом под S3).',
      content: workersStorage,
    },
    {
      path: 'workers/requirements.txt',
      language: 'text',
      description: 'Python-зависимости Celery-воркеров (yt-dlp, YouTube API, google-genai, boto3).',
      content: workersRequirements,
    },
    {
      path: 'workers/Dockerfile',
      language: 'dockerfile',
      description: 'Образ Docker для воркеров с установленным FFmpeg.',
      content: workersDockerfile,
    },
    {
      path: 'README.md',
      language: 'markdown',
      description: 'Инструкция по развёртыванию на VPS и настройке секретов.',
      content: readmeMd,
    },
  ];
}

export async function createDockerBundleZip(): Promise<Buffer> {
  const zip = new JSZip();
  const files = buildDockerBundleFiles();
  for (const file of files) {
    zip.file(file.path, file.content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
