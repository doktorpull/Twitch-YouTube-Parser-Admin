import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Container,
  Film,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Radio,
  RefreshCw,
  Settings as SettingsIcon,
  Sun,
  UploadCloud,
  X,
} from 'lucide-react';
import { AuthGate } from './components/AuthGate.tsx';
import { ChannelsView } from './components/ChannelsView.tsx';
import { DockerBundleView } from './components/DockerBundleView.tsx';
import { OverviewView } from './components/OverviewView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { UploadsView } from './components/UploadsView.tsx';
import { VideosView } from './components/VideosView.tsx';
import { api, InsufficientDiskSpaceError, setAuthToken } from './lib/api.ts';
import type {
  AppSettings,
  AuthStatus,
  Channel,
  DashboardSummary,
  DockerBundleFile,
  MediaCapabilities,
  UploadJob,
  Video,
  VideoStatus,
  YouTubeOAuthInfo,
} from './types.ts';

type RouteKey = 'overview' | 'channels' | 'videos' | 'uploads' | 'settings' | 'docker';

const ROUTE_PATHS: Record<RouteKey, string> = {
  overview: '/twitch/',
  channels: '/twitch/channels',
  videos: '/twitch/videos',
  uploads: '/twitch/uploads',
  settings: '/twitch/settings',
  docker: '/twitch/docker',
};

const ROUTE_TITLES: Record<RouteKey, string> = {
  overview: 'Обзор системы',
  channels: 'Каналы Twitch',
  videos: 'Видео и статусы',
  uploads: 'Загрузки YouTube',
  settings: 'Настройки',
  docker: 'Пакет Docker Compose',
};

function parseRouteFromPath(pathname: string): RouteKey {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/twitch/channels') return 'channels';
  if (clean === '/twitch/videos') return 'videos';
  if (clean === '/twitch/uploads') return 'uploads';
  if (clean === '/twitch/settings') return 'settings';
  if (clean === '/twitch/docker') return 'docker';
  return 'overview';
}

const DEFAULT_SETTINGS_STATE: AppSettings = {
  ai_clipping_enabled: false,
  download_quality: 'best',
  poll_interval_default: 15,
  max_uploads_per_day: 6,
  youtube_default_privacy: 'unlisted',
  retention_days: 20,
  storage_backend: 'local',
  s3_bucket: '',
  s3_endpoint: '',
  s3_region: 'ru-central1',
  s3_force_path_style: true,
  ftp_host: '',
  ftp_port: 21,
  ftp_user: '',
  ftp_password: '',
  ftp_secure: false,
  ftp_remote_dir: '/twitch_videos',
  ftp_direct_stream: true,
  auto_upload_enabled: false,
  auto_delete_after_upload: false,
  youtube_channel_name: 'Игровой Компас — VOD Архив',
  youtube_oauth_connected: false,
  youtube_daily_quota_limit: 10000,
  split_long_videos_enabled: false,
};

export default function App() {
  const [route, setRoute] = useState<RouteKey>(() => parseRouteFromPath(window.location.pathname));
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    return localStorage.getItem('twitch_admin_dark') === 'true';
  });

  useEffect(() => {
    localStorage.setItem('twitch_admin_dark', String(darkMode));
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [darkMode]);

  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [videos, setVideos] = useState<Video[]>([]);
  const [uploads, setUploads] = useState<UploadJob[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS_STATE);
  const [oauthInfo, setOauthInfo] = useState<YouTubeOAuthInfo | null>(null);
  const [capabilities, setCapabilities] = useState<MediaCapabilities | null>(null);
  const [dockerFiles, setDockerFiles] = useState<DockerBundleFile[]>([]);

  const [loadingData, setLoadingData] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedOnceRef = useRef(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [videoStatusFilter, setVideoStatusFilter] = useState<VideoStatus | 'all'>('all');
  const [notice, setNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);

  const showNotice = useCallback((type: 'info' | 'error', text: string) => {
    setNotice({ type, text });
    setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  useEffect(() => {
    if (window.location.pathname === '/' || window.location.pathname === '/twitch') {
      window.history.replaceState({}, '', '/twitch/');
    }
    const onPopState = () => {
      setRoute(parseRouteFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((nextRoute: RouteKey) => {
    setRoute(nextRoute);
    setMobileMenuOpen(false);
    const targetPath = ROUTE_PATHS[nextRoute];
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  }, []);

  const loadAllData = useCallback(
    async (options: { silent?: boolean } = {}) => {
      const showSkeleton = !options.silent && !hasLoadedOnceRef.current;
      if (showSkeleton) {
        setLoadingData(true);
      } else if (!options.silent) {
        setRefreshing(true);
      }

      try {
        const [dashRes, chRes, vidRes, upRes, setRes, oauthRes, capRes, docRes] = await Promise.all([
          api.getDashboard(),
          api.listChannels(),
          api.listVideos(),
          api.listUploads(),
          api.getSettings(),
          api.getYouTubeOAuthInfo(),
          api.getSystemCapabilities(),
          api.getDockerFiles(),
        ]);
        hasLoadedOnceRef.current = true;
        setSummary(dashRes);
        setChannels(chRes);
        setVideos(vidRes);
        setUploads(upRes);
        setSettings(setRes);
        setOauthInfo(oauthRes);
        setCapabilities(capRes);
        setDockerFiles(docRes);
      } catch (err) {
        if (!options.silent) {
          showNotice('error', err instanceof Error ? err.message : 'Ошибка загрузки данных.');
        }
      } finally {
        if (showSkeleton) setLoadingData(false);
        if (!options.silent) setRefreshing(false);
      }
    },
    [showNotice]
  );

  const pollActiveJobs = useCallback(async () => {
    try {
      const [dashRes, vidRes, upRes] = await Promise.all([
        api.getDashboard(),
        api.listVideos(),
        api.listUploads(),
      ]);
      setSummary(dashRes);
      setVideos(vidRes);
      setUploads(upRes);
    } catch {
      // Ignore transient background poll failures without disturbing UI
    }
  }, []);

  const hasActiveJob = videos.some((v) => v.status === 'downloading' || v.status === 'uploading');

  useEffect(() => {
    if (!hasActiveJob || !authStatus?.authenticated) return;
    const timer = setInterval(() => {
      void pollActiveJobs();
    }, 4000);
    return () => clearInterval(timer);
  }, [hasActiveJob, authStatus?.authenticated, pollActiveJobs]);

  useEffect(() => {
    api
      .getAuthStatus()
      .then((status) => {
        setAuthStatus(status);
        setAuthChecked(true);
        if (status.authenticated) {
          void loadAllData();
        }
      })
      .catch(() => {
        setAuthStatus({ configured: false, authenticated: false, username: null, source: 'unconfigured' });
        setAuthChecked(true);
      });
  }, [loadAllData]);

  function handleAuthenticated(token: string, username: string) {
    setAuthToken(token);
    setAuthStatus((prev) => ({
      configured: true,
      authenticated: true,
      username,
      source: prev?.source === 'unconfigured' ? 'preview_setup' : prev?.source || 'server_env',
    }));
    loadAllData();
  }

  function handleLogout() {
    setAuthToken(null);
    hasLoadedOnceRef.current = false;
    setAuthStatus((prev) =>
      prev ? { ...prev, authenticated: false, username: null } : null
    );
  }

  if (!authChecked || !authStatus) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Подключение к серверу админ-панели...
      </div>
    );
  }

  if (!authStatus.authenticated) {
    return <AuthGate authStatus={authStatus} onAuthenticated={handleAuthenticated} />;
  }

  const navItems: Array<{ key: RouteKey; label: string; icon: typeof LayoutDashboard }> = [
    { key: 'overview', label: 'Обзор', icon: LayoutDashboard },
    { key: 'channels', label: 'Каналы Twitch', icon: Radio },
    { key: 'videos', label: 'Видео и статусы', icon: Film },
    { key: 'uploads', label: 'Загрузки YouTube', icon: UploadCloud },
    { key: 'settings', label: 'Настройки', icon: SettingsIcon },
    { key: 'docker', label: 'Docker Compose', icon: Container },
  ];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex-col">
        <div className="h-14 px-5 border-b border-slate-200 dark:border-slate-800 flex items-center">
          <a
            href="/twitch/"
            onClick={(e) => {
              e.preventDefault();
              navigate('overview');
            }}
            className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap"
          >
            igrovoikompas / twitch
          </a>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = route === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => navigate(item.key)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-violet-50 dark:bg-violet-950/60 text-violet-900 dark:text-violet-200'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-violet-700 dark:text-violet-400' : 'text-slate-400 dark:text-slate-500'}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
          <div className="truncate">
            <div className="font-medium text-slate-900 dark:text-slate-100 truncate">{authStatus.username}</div>
            <div className="text-slate-500 dark:text-slate-400">Администратор</div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            title="Выйти"
            className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden bg-slate-950/40 flex">
          <aside className="w-64 bg-white dark:bg-slate-900 h-full border-r border-slate-200 dark:border-slate-800 flex flex-col">
            <div className="h-14 px-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-sm font-bold text-slate-900 dark:text-slate-100">igrovoikompas / twitch</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-500 dark:text-slate-400 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = route === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => navigate(item.key)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg cursor-pointer ${
                      active ? 'bg-violet-50 dark:bg-violet-950/60 text-violet-900 dark:text-violet-200' : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <span className="font-medium text-slate-800 dark:text-slate-200">{authStatus.username}</span>
              <button type="button" onClick={handleLogout} className="text-slate-600 dark:text-slate-400 cursor-pointer">
                Выйти
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              aria-label="Открыть меню"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-slate-400 dark:text-slate-500 hidden sm:inline">igrovoikompas.ru / twitch /</span>
              <h1 className="font-semibold text-slate-900 dark:text-slate-100 truncate">{ROUTE_TITLES[route]}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDarkMode(!darkMode)}
              title={darkMode ? 'Включить светлую тему' : 'Включить тёмную тему'}
              className="p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-700" />}
            </button>

            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={refreshing || loadingData}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing || loadingData ? 'animate-spin' : ''}`} />
              <span>Обновить</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-[1280px] w-full mx-auto space-y-4">
          {notice && (
            <div
              className={`px-4 py-2.5 text-xs font-medium rounded-lg border flex items-center justify-between gap-4 ${
                notice.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-white border-slate-300 text-slate-800'
              }`}
            >
              <span>{notice.text}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-current opacity-60 hover:opacity-100 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {route === 'overview' && (
            <OverviewView
              summary={summary}
              loading={loadingData}
              onNavigateVideos={(status) => {
                setVideoStatusFilter(status || 'all');
                navigate('videos');
              }}
              onRunCleanup={async () => {
                setCleanupBusy(true);
                try {
                  const res = await api.runCleanup();
                  showNotice(
                    'info',
                    res.deletedCount > 0
                      ? `Автоочистка выполнена: удалено файлов — ${res.deletedCount}.`
                      : 'Просроченных файлов старше 20 дней не обнаружено.'
                  );
                  await loadAllData({ silent: true });
                } catch (err) {
                  showNotice('error', err instanceof Error ? err.message : 'Ошибка очистки.');
                } finally {
                  setCleanupBusy(false);
                }
              }}
              cleanupBusy={cleanupBusy}
            />
          )}

          {route === 'channels' && (
            <ChannelsView
              channels={channels}
              settings={settings}
              loading={loadingData}
              onCreateChannel={async (data) => {
                await api.createChannel(data);
                showNotice('info', 'Канал Twitch добавлен в мониторинг.');
                await loadAllData({ silent: true });
              }}
              onUpdateChannel={async (id, data) => {
                await api.updateChannel(id, data);
                await loadAllData({ silent: true });
              }}
              onDeleteChannel={async (id) => {
                await api.deleteChannel(id);
                showNotice('info', 'Канал удалён.');
                await loadAllData({ silent: true });
              }}
              onPollChannel={async (id) => {
                try {
                  const res = await api.pollChannel(id);
                  showNotice(
                    'info',
                    res.message || `Опрос завершён: новых видео — ${res.discoveredCount}.`
                  );
                  await loadAllData({ silent: true });
                } catch (err) {
                  showNotice('error', err instanceof Error ? err.message : 'Ошибка опроса.');
                }
              }}
            />
          )}

          {route === 'videos' && (
            <VideosView
              videos={videos}
              channels={channels}
              settings={settings}
              capabilities={capabilities}
              statusFilter={videoStatusFilter}
              onStatusFilterChange={setVideoStatusFilter}
              loading={loadingData}
              onCreateVideo={async (data) => {
                await api.createVideo(data);
                showNotice('info', 'Ссылка добавлена в очередь обработки.');
                await loadAllData({ silent: true });
              }}
              onStartAutoQueue={async () => {
                try {
                  const res = await api.startAutoQueue();
                  showNotice('info', res.message);
                  await loadAllData({ silent: true });
                } catch (err) {
                  if (err instanceof InsufficientDiskSpaceError) {
                    throw err;
                  }
                  showNotice('error', err instanceof Error ? err.message : 'Не удалось запустить очередь.');
                }
              }}
              onAdvanceVideo={async (id) => {
                try {
                  await api.advanceVideo(id);
                  showNotice('info', 'Этап обработки видео обновлён.');
                  await loadAllData({ silent: true });
                } catch (err) {
                  if (err instanceof InsufficientDiskSpaceError) {
                    throw err;
                  }
                  showNotice('error', err instanceof Error ? err.message : 'Не удалось выполнить этап.');
                }
              }}
              onCancelDownload={async (id) => {
                try {
                  await api.cancelDownload(id);
                  showNotice('info', 'Скачивание файла остановлено, временные части удалены.');
                  await loadAllData({ silent: true });
                } catch (err) {
                  showNotice('error', err instanceof Error ? err.message : 'Не удалось остановить скачивание.');
                }
              }}
              onRetryVideo={async (id) => {
                await api.retryVideo(id);
                showNotice('info', 'Видео возвращено в очередь.');
                await loadAllData({ silent: true });
              }}
              onDeleteLocalFile={async (id) => {
                try {
                  await api.deleteLocalFile(id);
                  showNotice('info', 'Локальный видеофайл удалён с диска.');
                  await loadAllData({ silent: true });
                } catch (err) {
                  showNotice('error', err instanceof Error ? err.message : 'Ошибка удаления файла.');
                }
              }}
              onDeleteVideo={async (id) => {
                await api.deleteVideo(id);
                showNotice('info', 'Запись о видео удалена.');
                await loadAllData({ silent: true });
              }}
              onUpdateVideo={async (id, data) => {
                await api.updateVideo(id, data);
                await loadAllData({ silent: true });
              }}
              onAnalyzeAi={async (id) => {
                try {
                  await api.analyzeVideoAi(id);
                  showNotice('info', 'Gemini AI сформировал метаданные и хайлайты для FFmpeg.');
                  await loadAllData({ silent: true });
                } catch (err) {
                  showNotice('error', err instanceof Error ? err.message : 'Ошибка Gemini AI.');
                }
              }}
            />
          )}

          {route === 'uploads' && (
            <UploadsView
              jobs={uploads}
              settings={settings}
              summary={summary}
              oauthInfo={oauthInfo}
              loading={loadingData}
              onOAuthUpdated={async (message) => {
                showNotice('info', message);
                await loadAllData({ silent: true });
              }}
              onOAuthError={(message) => showNotice('error', message)}
            />
          )}

          {route === 'settings' && (
            <SettingsView
              settings={settings}
              authStatus={authStatus}
              onSave={async (next) => {
                await api.updateSettings(next);
                showNotice('info', 'Настройки системы сохранены.');
                await loadAllData({ silent: true });
              }}
              onClearTemporary={async () => {
                const res = await api.clearTemporaryTables();
                showNotice(
                  'info',
                  `Таблицы очищены: видео — ${res.deletedVideos}, задач — ${res.deletedJobs}, логов — ${res.deletedLogs}, файлов — ${res.deletedFiles}.`
                );
                await loadAllData({ silent: true });
              }}
            />
          )}

          {route === 'docker' && <DockerBundleView files={dockerFiles} loading={loadingData} />}
        </main>
      </div>
    </div>
  );
}
