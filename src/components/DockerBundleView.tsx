import { useState } from 'react';
import { Check, Copy, Download, FileCode2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { DockerBundleFile } from '../types.ts';

interface DockerBundleViewProps {
  files: DockerBundleFile[];
  loading: boolean;
}

export function DockerBundleView({ files, loading }: DockerBundleViewProps) {
  const [selectedPath, setSelectedPath] = useState<string>('docker-compose.yml');
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);

  const activeFile = files.find((f) => f.path === selectedPath) || files[0] || null;

  async function handleDownloadZip() {
    setDownloading(true);
    try {
      await api.downloadDockerZip();
    } finally {
      setDownloading(false);
    }
  }

  function handleCopy() {
    if (!activeFile) return;
    navigator.clipboard.writeText(activeFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Серверный пакет Docker Compose (igrovoikompas.ru/twitch/)
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Включает Nginx reverse-proxy для /twitch/, FastAPI, Celery-воркеры (yt-dlp, FFmpeg, YouTube API, TTL 20 дн.), PostgreSQL, Redis и скрипт setup_admin.sh.
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadZip}
          disabled={downloading || files.length === 0}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <Download className="w-4 h-4" />
          <span>{downloading ? 'Сборка архива...' : 'Скачать архив Docker (.zip)'}</span>
        </button>
      </div>

      {loading ? (
        <div className="h-96 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg animate-pulse" />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300">
              Файлы проекта ({files.length})
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[540px] overflow-y-auto">
              {files.map((file) => {
                const isSelected = activeFile?.path === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    className={`w-full text-left px-4 py-2.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-violet-50 dark:bg-violet-950/60 text-violet-900 dark:text-violet-200'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-2 font-mono text-xs font-medium">
                      <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{file.path}</span>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-2">{file.description}</p>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="lg:col-span-8 bg-slate-950 border border-slate-800 rounded-lg overflow-hidden flex flex-col">
            {activeFile && (
              <>
                <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-4">
                  <div className="font-mono text-xs text-slate-200 truncate">{activeFile.path}</div>
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs text-slate-300 hover:text-white bg-slate-800 rounded cursor-pointer whitespace-nowrap"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'Скопировано' : 'Копировать'}</span>
                  </button>
                </div>
                <pre className="p-4 text-xs font-mono text-slate-200 overflow-auto max-h-[500px] leading-relaxed">
                  <code>{activeFile.content}</code>
                </pre>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
