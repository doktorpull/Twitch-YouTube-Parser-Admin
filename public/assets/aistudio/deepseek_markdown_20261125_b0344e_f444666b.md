# Техническое задание: автономный парсер Twitch → YouTube

**Версия:** 1.0
**Дата:** 2026-11-25
**Адрес админки:** `http://igrovoikompas.ru/twitch/`

---

## 1. Общая концепция и границы проекта

### 1.1. Назначение системы

Автономный сервис, который отслеживает указанные пользователем каналы Twitch,
скачивает новые VOD/клипы через `yt-dlp`, опционально обрабатывает их
AI-модулем и публикует на YouTube через YouTube Data API v3.

### 1.2. Входит в scope

- Админ-панель по адресу `http://igrovoikompas.ru/twitch/` (за обратным прокси, путь `/twitch/`).
- Добавление каналов и разовых ссылок на видео.
- Автоматический polling каналов на новые VOD (без Twitch Helix API).
- Скачивание, хранение и отслеживание статусов.
- Опциональная AI-нарезка (включается в настройках).
- Автоматическая загрузка на YouTube (с учётом квот).
- Полный Docker Compose для развёртывания на сервере.

### 1.3. Вне scope (первая итерация)

- Использование Twitch Helix API — сознательный отказ.
- Поддержка закрытых/платных VOD без cookies (возможно позже как опция с `cookies.txt`).
- Мобильное приложение.
- Публичный API для внешних клиентов.

### 1.4. Ключевые технические решения

- **Скачивание:** `yt-dlp` + `FFmpeg` (без Twitch API).
- **Обнаружение новых видео:** polling страницы канала через `yt-dlp --flat-playlist`.
- **Отслеживание обработанных:** `yt-dlp --download-archive`.
- **AI-нарезка:** опциональный модуль (по умолчанию выключен).
- **Загрузка:** YouTube Data API v3 + OAuth 2.0.

---

## 2. Архитектура и Docker-сервисы

Система разворачивается как набор контейнеров через `docker-compose.yml`.

| Сервис | Роль | Технология | Особенности |
| :--- | :--- | :--- | :--- |
| `nginx` | Reverse proxy, отдаёт админку по `/twitch/` | Nginx | Проксирует запросы к `api` и `frontend`; SSL-терминация |
| `frontend` | Админ-панель (SPA) | React / Vue | Собирается в статику, отдаётся через nginx |
| `api` | REST API для админки | FastAPI (Python) | Аутентификация, CRUD каналов/видео, настройки |
| `worker-discovery` | Polling каналов Twitch | Celery worker + `yt-dlp` | Раз в N минут проверяет каналы, ставит новые видео в очередь |
| `worker-download` | Скачивание VOD | Celery worker + `yt-dlp` + `FFmpeg` | Скачивает в локальное/сетевое хранилище |
| `worker-ai` | AI-нарезка (опция) | Celery worker + модуль нарезки | Запускается только если AI включён в настройках |
| `worker-upload` | Загрузка на YouTube | Celery worker + YouTube Data API v3 | OAuth 2.0, управление квотами |
| `redis` | Брокер задач и кэш | Redis | Celery broker + result backend |
| `postgres` | Основная БД | PostgreSQL | Каналы, видео, статусы, настройки, логи |
| `flower` | Мониторинг Celery (опция) | Flower | Веб-интерфейс для отслеживания очередей |

**Хранилище файлов:** локальная директория на сервере (volume) или S3-совместимое
хранилище. На старте — volume; в коде предусмотреть абстракцию для последующего
переключения на S3 без переписывания кода.

**Профили Docker Compose:**
- `ai` — запускает `worker-ai` (только если AI включён).
- `monitoring` — запускает `flower`.

---

## 3. Модель данных

### 3.1. Сущности

| Сущность | Поля (минимум) | Назначение |
| :--- | :--- | :--- |
| `Channel` | `id`, `twitch_url`, `name`, `is_active`, `poll_interval_minutes`, `auto_upload`, `ai_clipping_enabled`, `created_at` | Канал-источник. `ai_clipping_enabled` — переключатель AI на уровне канала (переопределяет глобальную настройку) |
| `Video` | `id`, `channel_id` (nullable), `source_url`, `twitch_video_id`, `title`, `duration_seconds`, `status`, `local_path`, `youtube_video_id`, `error_message`, `created_at`, `updated_at` | Каждое обнаруженное или добавленное видео. `status` — ключевое поле для админки |
| `UploadJob` | `id`, `video_id`, `youtube_channel_id`, `status`, `quota_consumed`, `scheduled_at` | Отдельная сущность для загрузок, чтобы управлять квотами и повторными попытками |
| `Settings` | `key`, `value` (JSON) | Глобальные настройки: `ai_clipping_enabled`, `poll_interval_default`, `youtube_oauth_tokens` (зашифровано), `max_uploads_per_day` |

### 3.2. Статусы видео (жизненный цикл)
