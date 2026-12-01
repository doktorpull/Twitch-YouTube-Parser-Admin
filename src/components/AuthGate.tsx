import { useState, type FormEvent } from 'react';
import { Lock, Server, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { AuthStatus } from '../types.ts';

interface AuthGateProps {
  authStatus: AuthStatus;
  onAuthenticated: (token: string, username: string) => void;
}

export function AuthGate({ authStatus, onAuthenticated }: AuthGateProps) {
  const isSetupMode = !authStatus.configured;
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (isSetupMode && password !== confirmPassword) {
      setError('Пароли не совпадают.');
      return;
    }

    setLoading(true);
    try {
      const result = isSetupMode
        ? await api.setupAdmin(username, password)
        : await api.login(username, password);
      onAuthenticated(result.token, result.username);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка входа.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8">
        <div className="mb-6">
          <div className="flex items-center gap-2.5 text-slate-900 mb-2">
            <Lock className="w-5 h-5 text-violet-700 shrink-0" />
            <h1 className="text-xl font-bold tracking-tight">
              {isSetupMode ? 'Настройка доступа к админке' : 'Вход в панель управления'}
            </h1>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            igrovoikompas.ru/twitch/ — автономный парсер Twitch → YouTube.
          </p>
        </div>

        <div className="mb-6 p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600 space-y-1.5">
          <div className="flex items-center gap-2 font-medium text-slate-800">
            {authStatus.source === 'server_file' || authStatus.source === 'server_env' ? (
              <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
            ) : (
              <Server className="w-4 h-4 text-slate-700 shrink-0" />
            )}
            <span>
              {authStatus.source === 'server_file' && 'Источник: закрытый серверный файл учётных данных'}
              {authStatus.source === 'server_env' && 'Источник: закрытые переменные окружения сервера'}
              {authStatus.source === 'preview_setup' && 'Источник: серверное хранилище (переопределяется файлом .env)'}
              {authStatus.source === 'unconfigured' && 'Серверный файл секретов ещё не задан'}
            </span>
          </div>
          <p className="leading-relaxed">
            {isSetupMode
              ? 'Задайте логин и пароль для предпросмотра. На VPS учётные данные хранятся в закрытом файле secrets/admin.env с правами 600 (вне доступа Nginx).'
              : 'Проверка выполняется на сервере через scrypt без сохранения пароля в браузере.'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="admin-username" className="block text-sm font-medium text-slate-700 mb-1.5">
              Логин администратора
            </label>
            <input
              id="admin-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
              placeholder="admin"
            />
          </div>

          <div>
            <label htmlFor="admin-password" className="block text-sm font-medium text-slate-700 mb-1.5">
              Пароль
            </label>
            <input
              id="admin-password"
              type="password"
              required
              autoComplete={isSetupMode ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
              placeholder={isSetupMode ? 'Минимум 8 символов' : 'Введите пароль'}
            />
          </div>

          {isSetupMode && (
            <div>
              <label htmlFor="admin-password-confirm" className="block text-sm font-medium text-slate-700 mb-1.5">
                Подтверждение пароля
              </label>
              <input
                id="admin-password-confirm"
                type="password"
                required
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
                placeholder="Повторите пароль"
              />
            </div>
          )}

          {error && (
            <div className="p-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 px-4 text-sm font-medium text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            {loading ? 'Проверка...' : isSetupMode ? 'Сохранить и войти' : 'Войти в админку'}
          </button>
        </form>
      </div>
    </div>
  );
}
