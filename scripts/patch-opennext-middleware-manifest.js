#!/usr/bin/env node
/* eslint-disable no-console, @typescript-eslint/no-var-requires */
/**
 * Apply OpenNext's `getMiddlewareManifest` patch to the generated server bundle.
 *
 * OpenNext expects `NextNodeServer#getMiddlewareManifest` to be patched to `return null`
 * (middleware runs in the separate `middleware/handler.mjs` bundle, so the Next server
 * must never load `middleware-manifest.json`). @opennextjs/cloudflare applies that patch
 * to the traced `next/dist/server/next-server.js`, but with pnpm the traced `node_modules`
 * entry is a symlink to the workspace store, so esbuild bundles the *unpatched* file and
 * every request dies on Workers with:
 *
 *   Error: Dynamic require of "/.next/server/middleware-manifest.json" is not supported
 *
 * Upstream: opennextjs/opennextjs-cloudflare#1232, #1380, cloudflare/workers-sdk#10236.
 * The rule itself is `removeMiddlewareManifestRule` in @opennextjs/aws `patchNextServer`.
 *
 * Remove this script once `pnpm build:cloudflare` produces a bundle that already returns
 * `null` from `getMiddlewareManifest`.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const UNPATCHED_CALL = 'require(this.middlewareManifestPath)';
const PATCHED_METHOD = 'getMiddlewareManifest(){return null}';
const METHOD_PATTERN =
  /getMiddlewareManifest\(\)\{[^{}]*require\(this\.middlewareManifestPath\)[^{}]*\}/;

const serverFunctionsDir = path.join(
  __dirname,
  '../.open-next/server-functions'
);

// `default/handler.mjs` (single app) or `default/<package-path>/handler.mjs` (monorepo).
function findHandlerFiles(dir, depth = 0) {
  if (!fs.existsSync(dir) || depth > 3) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      found.push(...findHandlerFiles(full, depth + 1));
    } else if (entry.name === 'handler.mjs') {
      found.push(full);
    }
  }
  return found;
}

const handlers = findHandlerFiles(serverFunctionsDir);
if (handlers.length === 0) {
  console.error(
    `patch-opennext-middleware-manifest: no handler.mjs under ${serverFunctionsDir}; run pnpm build:cloudflare first.`
  );
  process.exit(1);
}

let patchedCount = 0;

for (const handler of handlers) {
  const original = fs.readFileSync(handler, 'utf8');
  const relative = path.relative(process.cwd(), handler);

  if (!original.includes(UNPATCHED_CALL)) {
    console.log(
      `patch-opennext-middleware-manifest: ${relative} already patched, nothing to do`
    );
    continue;
  }

  const patched = original.replace(METHOD_PATTERN, PATCHED_METHOD);
  if (patched === original || patched.includes(UNPATCHED_CALL)) {
    console.error(
      `patch-opennext-middleware-manifest: could not rewrite getMiddlewareManifest in ${relative}.`
    );
    console.error(
      'The OpenNext output changed; update this script or the @opennextjs/cloudflare version.'
    );
    process.exit(1);
  }

  fs.writeFileSync(handler, patched);
  patchedCount += 1;
  console.log(
    `patch-opennext-middleware-manifest: patched ${relative} (getMiddlewareManifest -> null)`
  );
}

console.log(
  `patch-opennext-middleware-manifest: ${patchedCount} handler(s) patched, ${handlers.length} checked`
);
