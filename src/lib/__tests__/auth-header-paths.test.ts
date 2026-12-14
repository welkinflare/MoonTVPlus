import { shouldInjectAuthSecret } from '@/lib/auth-header-paths';

// Table-driven guard for Important 4: the Worker must not hand the live HMAC key
// to paths that never run middleware. Each row is a prefix from the matcher's
// negative lookahead in src/middleware.ts.
const EXCLUDED: Array<[label: string, path: string]> = [
  ['next static', '/_next/static/chunks/main-app.js'],
  ['next image', '/_next/image'],
  ['favicon', '/favicon.ico'],
  ['login page', '/login'],
  ['register page', '/register'],
  ['setup page', '/setup'],
  ['oidc register page', '/oidc-register'],
  ['qr login page', '/qr-login'],
  ['warning page', '/warning'],
  ['tv login page', '/tv/login'],
  ['api setup', '/api/setup'],
  ['api setup status', '/api/setup/status'],
  ['api login', '/api/login'],
  ['api register', '/api/register'],
  ['api logout', '/api/logout'],
  ['api auth oidc', '/api/auth/oidc/login'],
  ['api auth qr', '/api/auth/qr/create'],
  ['api auth refresh', '/api/auth/refresh'],
  ['api telegram login', '/api/telegram/login'],
  ['api telegram config', '/api/telegram/config'],
  ['api telegram webhook', '/api/telegram/webhook'],
  ['api cron', '/api/cron/mtvpls'],
  ['api server config', '/api/server-config'],
  ['api proxy m3u8', '/api/proxy-m3u8'],
  ['api cms proxy', '/api/cms-proxy'],
  ['api tvbox subscribe', '/api/tvbox/subscribe'],
  ['api theme css', '/api/theme/css'],
  ['api openlist cms proxy', '/api/openlist/cms-proxy/abc'],
  ['api openlist play', '/api/openlist/play/abc'],
  ['api openlist proxy', '/api/openlist/proxy/abc/file.mp4'],
  ['api emby cms proxy', '/api/emby/cms-proxy/abc'],
  ['api emby play', '/api/emby/play/abc/file.mp4'],
  ['api emby subtitle', '/api/emby/subtitle/abc/file.srt'],
  ['api emby sources', '/api/emby/sources'],
  ['tvbox', '/tvbox/playlist.m3u'],
  ['icons', '/icons/icon-192.png'],
  ['logo', '/logo.png'],
  ['screenshot', '/screenshot.png'],
  ['robots', '/robots.txt'],
  ['manifest', '/manifest.json'],
];

const INCLUDED: Array<[label: string, path: string]> = [
  ['home page', '/'],
  ['movie page', '/movie/123'],
  ['tv mode page', '/tv'],
  ['search api', '/api/search'],
  ['watchroom api', '/api/watch-room/status'],
  // Covered by middleware even though it lives under /api/auth.
  ['auth devices api', '/api/auth/devices'],
  // Covered by middleware even though /api/openlist and /api/emby are partly excluded.
  ['openlist list api', '/api/openlist/list'],
  ['openlist refresh api', '/api/openlist/refresh'],
  ['emby list api', '/api/emby/list'],
  ['emby views api', '/api/emby/views'],
  // Only /api/tvbox/subscribe is excluded, not the whole prefix.
  ['tvbox sources api', '/api/tvbox/sources'],
];

describe('shouldInjectAuthSecret', () => {
  test.each(EXCLUDED)('skips the middleware-excluded %s path', (_label, path) => {
    expect(shouldInjectAuthSecret(path)).toBe(false);
  });

  test.each(INCLUDED)('injects for the middleware-covered %s path', (_label, path) => {
    expect(shouldInjectAuthSecret(path)).toBe(true);
  });
});
