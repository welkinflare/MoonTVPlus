'use client';

import { AlertCircle, Eye, EyeOff, Lock, User } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { useSite } from '@/components/SiteProvider';
import { ThemeToggle } from '@/components/ThemeToggle';

// 首次初始化页面：沿用登录页的视觉语言（渐变卡片 + 绿色主色）。
// 用户名由 USERNAME 环境变量决定，只读展示；用户只需要设置密码。
export default function SetupPage() {
  const router = useRouter();
  const { siteName } = useSite();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [checking, setChecking] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 挂载时确认是否真的需要初始化；已经初始化过的实例直接回登录页。
  useEffect(() => {
    let cancelled = false;

    const loadStatus = async () => {
      try {
        const res = await fetch('/api/setup/status', { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;

        if (!res.ok) {
          setError(data?.error ?? '读取初始化状态失败');
          return;
        }
        if (data?.needsSetup === false) {
          router.replace('/login');
          return;
        }
        if (typeof data?.username === 'string') {
          setUsername(data.username);
        }
      } catch (_) {
        if (!cancelled) setError('网络错误，请稍后重试');
      } finally {
        if (!cancelled) setChecking(false);
      }
    };

    loadStatus();

    return () => {
      cancelled = true;
    };
  }, [router]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);

    if (password.length < 8) {
      setError('密码至少 8 位');
      return;
    }
    if (password === username) {
      setError('密码不能与用户名相同');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }

    try {
      setLoading(true);
      const res = await fetch('/api/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });

      if (res.ok) {
        router.replace('/login');
        return;
      }

      const data = await res.json().catch(() => ({}));
      setError(data?.error ?? '初始化失败，请稍后重试');

      // 409 = 已经被其他请求初始化完成，直接去登录。
      if (res.status === 409) {
        router.replace('/login');
      }
    } catch (_) {
      setError('网络错误，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className='relative min-h-screen flex items-center justify-center px-4 overflow-hidden'>
      <div className='absolute top-4 right-4'>
        <ThemeToggle />
      </div>
      <div className='relative z-10 w-full max-w-md rounded-3xl bg-gradient-to-b from-white/90 via-white/70 to-white/40 dark:from-zinc-900/90 dark:via-zinc-900/70 dark:to-zinc-900/40 shadow-2xl p-10 dark:border dark:border-zinc-800'>
        <h1 className='text-green-600 tracking-tight text-center text-3xl font-extrabold mb-2 bg-clip-text drop-shadow-sm'>
          {siteName}
        </h1>
        <p className='mb-8 text-center text-sm text-gray-600 dark:text-gray-400'>
          首次使用，请先初始化管理员账号
        </p>

        <form onSubmit={handleSubmit} className='space-y-8'>
          <div>
            <label htmlFor='username' className='sr-only'>
              用户名
            </label>
            <div className='relative'>
              <div className='absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none'>
                <User className='h-5 w-5 text-gray-400 dark:text-gray-500' />
              </div>
              <input
                id='username'
                type='text'
                readOnly
                className='block w-full rounded-lg border-0 py-3 pl-10 pr-4 text-gray-500 dark:text-gray-400 shadow-sm ring-1 ring-white/60 dark:ring-white/20 focus:outline-none sm:text-base bg-white/40 dark:bg-zinc-800/40 cursor-not-allowed'
                placeholder='管理员用户名'
                value={username}
              />
            </div>
          </div>

          <div>
            <label htmlFor='password' className='sr-only'>
              密码
            </label>
            <div className='relative'>
              <div className='absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none'>
                <Lock className='h-5 w-5 text-gray-400 dark:text-gray-500' />
              </div>
              <input
                id='password'
                type={showPassword ? 'text' : 'password'}
                autoComplete='new-password'
                className='block w-full rounded-lg border-0 py-3 pl-10 pr-12 text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-white/60 dark:ring-white/20 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:ring-2 focus:ring-green-500 focus:outline-none sm:text-base bg-white/60 dark:bg-zinc-800/60'
                placeholder='设置密码（至少 8 位）'
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type='button'
                className='absolute inset-y-0 right-0 flex items-center pr-3 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? (
                  <EyeOff className='h-5 w-5' />
                ) : (
                  <Eye className='h-5 w-5' />
                )}
              </button>
            </div>
          </div>

          <div>
            <label htmlFor='confirm-password' className='sr-only'>
              确认密码
            </label>
            <div className='relative'>
              <div className='absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none'>
                <Lock className='h-5 w-5 text-gray-400 dark:text-gray-500' />
              </div>
              <input
                id='confirm-password'
                type={showPassword ? 'text' : 'password'}
                autoComplete='new-password'
                className='block w-full rounded-lg border-0 py-3 pl-10 pr-4 text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-white/60 dark:ring-white/20 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:ring-2 focus:ring-green-500 focus:outline-none sm:text-base bg-white/60 dark:bg-zinc-800/60'
                placeholder='再次输入密码'
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
          </div>

          {error && (
            <p className='flex items-start gap-2 text-sm text-red-600 dark:text-red-400'>
              <AlertCircle className='mt-0.5 h-4 w-4 shrink-0' />
              <span>{error}</span>
            </p>
          )}

          <button
            type='submit'
            disabled={checking || loading || !password || !confirmPassword}
            className='inline-flex w-full justify-center rounded-lg bg-green-600 py-3 text-base font-semibold text-white shadow-lg transition-all duration-200 hover:from-green-600 hover:to-blue-600 disabled:cursor-not-allowed disabled:opacity-50'
          >
            {loading ? '初始化中...' : '完成初始化'}
          </button>

          <div className='text-center'>
            <button
              type='button'
              onClick={() => router.replace('/login')}
              className='text-sm text-green-600 dark:text-green-400 hover:text-green-700 dark:hover:text-green-300 transition-colors'
            >
              已有管理员？返回登录
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
