// Worker 入口是否给某个请求注入内部签名密钥头（`x-mtv-auth-secret`）。
//
// 背景：Worker 入口把线上 HMAC 密钥放进内部请求头交给 middleware 验签，
// middleware 转发前会删掉它。但 `src/middleware.ts` 的 matcher 排除了一批路径
// （/setup、/api/login、/api/auth/*、/api/cron/*、媒体代理……），这些请求根本
// 不经过 middleware，注入只会把可伪造 cookie 的密钥白送给它们。所以注入必须
// 按 middleware 实际覆盖的路径来。
//
// 这个模块不依赖 Node/D1，可在 Worker 入口（edge）与测试里直接使用。

/**
 * middleware matcher 排除、因而不会执行 middleware 的前缀。
 *
 * **必须与 `src/middleware.ts` 的 `config.matcher` 保持一致。** 修改任何一边都要
 * 同步另一边，否则要么把密钥泄漏给不验签的路由，要么让受保护路由拿不到密钥而
 * 被误重定向到 `/setup`。
 */
const MIDDLEWARE_EXCLUDED_PREFIXES = [
  // matcher: _next/static | _next/image | favicon.ico
  '/_next/static',
  '/_next/image',
  '/favicon.ico',
  // matcher: login | register | setup | oidc-register | qr-login | warning | tv/login
  '/login',
  '/register',
  '/setup',
  '/oidc-register',
  '/qr-login',
  '/warning',
  '/tv/login',
  // matcher: api/setup | api/login | api/register | api/logout
  '/api/setup',
  '/api/login',
  '/api/register',
  '/api/logout',
  // matcher: api/auth/oidc | api/auth/qr | api/auth/refresh
  // 注意只有这三条被排除；/api/auth/devices 等仍走 middleware，需要密钥。
  '/api/auth/oidc',
  '/api/auth/qr',
  '/api/auth/refresh',
  // matcher: api/telegram/*
  '/api/telegram/login',
  '/api/telegram/config',
  '/api/telegram/webhook',
  // matcher: api/cron/
  '/api/cron/',
  // matcher: api/server-config | api/proxy-m3u8 | api/cms-proxy | api/tvbox/subscribe | api/theme/css
  '/api/server-config',
  '/api/proxy-m3u8',
  '/api/cms-proxy',
  '/api/tvbox/subscribe',
  '/api/theme/css',
  // matcher: api/openlist/{cms-proxy,play,proxy}
  // 其余 /api/openlist/*（list/refresh/detail…）仍走 middleware，需要密钥。
  '/api/openlist/cms-proxy',
  '/api/openlist/play',
  '/api/openlist/proxy',
  // matcher: api/emby/{cms-proxy,play,subtitle,sources}
  // 其余 /api/emby/*（list/detail/views…）仍走 middleware，需要密钥。
  '/api/emby/cms-proxy',
  '/api/emby/play',
  '/api/emby/subtitle',
  '/api/emby/sources',
  // matcher: tvbox/
  '/tvbox/',
] as const;

/**
 * 静态资源前缀：middleware 放行它们，但也不参与验签，没必要携带密钥。
 * （`/_next/static`、`/_next/image`、`/favicon.ico` 已在上面的 matcher 列表里。）
 */
const STATIC_ASSET_PREFIXES = [
  '/icons/',
  '/logo.png',
  '/screenshot.png',
  '/robots.txt',
  '/manifest.json',
] as const;

/**
 * 该路径是否会经过 middleware（因而需要 Worker 注入签名密钥）。
 *
 * 采用前缀匹配，与 middleware matcher 的排除方式（正则里的 `login|setup|...`）
 * 语义一致：`/login` 的排除同样覆盖 `/login/...` 之类的子路径。
 */
export function shouldInjectAuthSecret(pathname: string): boolean {
  const excluded = [...MIDDLEWARE_EXCLUDED_PREFIXES, ...STATIC_ASSET_PREFIXES];
  return !excluded.some((prefix) => pathname.startsWith(prefix));
}
