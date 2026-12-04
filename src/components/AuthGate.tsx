import { useState, type FormEvent } from 'react';
import { Lock } from 'lucide-react';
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
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-6 text-slate-900 dark:text-slate-100">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 shadow-sm">
        <div className="mb-6">
          <div className="flex items-center gap-2.5 text-slate-900 dark:text-slate-100 mb-2">
            <Lock className="w-5 h-5 text-violet-700 dark:text-violet-400 shrink-0" />
            <h1 className="text-xl font-bold tracking-tight">
              {isSetupMode ? 'Настройка доступа к админке' : 'Вход в панель управления'}
            </h1>
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            igrovoikompas.ru/twitch/ — автономный парсер Twitch → YouTube.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="admin-username" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Логин администратора
            </label>
            <input
              id="admin-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3.5 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent placeholder:text-slate-400"
              placeholder="admin"
            />
          </div>

          <div>
            <label htmlFor="admin-password" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Пароль
            </label>
            <input
              id="admin-password"
              type="password"
              required
              autoComplete={isSetupMode ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3.5 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent placeholder:text-slate-400"
              placeholder={isSetupMode ? 'Минимум 8 символов' : 'Введите пароль'}
            />
          </div>

          {isSetupMode && (
            <div>
              <label htmlFor="admin-password-confirm" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Подтверждение пароля
              </label>
              <input
                id="admin-password-confirm"
                type="password"
                required
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full px-3.5 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent placeholder:text-slate-400"
                placeholder="Повторите пароль"
              />
            </div>
          )}

          {error && (
            <div className="p-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg">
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
