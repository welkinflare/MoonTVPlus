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
 * The script is idempotent (safe to chain after a build and before a deploy) and fails
 * loudly on drift: if a handler still references `middlewareManifestPath` but the method
 * body is neither the known buggy form nor `return null`, we cannot tell whether the
 * worker is safe, so the run exits non-zero instead of shipping a Worker that 500s.
 *
 * Remove this script once `pnpm build:cloudflare` produces a bundle that already returns
 * `null` from `getMiddlewareManifest`.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MANIFEST_REFERENCE = 'middlewareManifestPath';
const BUGGY_CALL = /\brequire\s*\(\s*this\.middlewareManifestPath\s*\)/;
const PATCHED_BODY = /^\s*return\s+null\s*;?\s*$/;
const METHOD_START = /getMiddlewareManifest\s*\(\s*\)\s*\{/g;
const BUGGY_METHOD =
  /getMiddlewareManifest\s*\(\s*\)\s*\{[^{}]*\brequire\s*\(\s*this\.middlewareManifestPath\s*\)[^{}]*\}/;
const PATCHED_METHOD = 'getMiddlewareManifest(){return null}';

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

/**
 * Classify every `getMiddlewareManifest()` definition in the bundle.
 *
 * - `buggy`: body loads the manifest through a dynamic `require`.
 * - `patched`: body is a bare `return null` (what OpenNext's rule produces).
 * - `drift`: anything else; we cannot prove the worker is safe.
 */
function analyzeHandler(code) {
  const states = [];
  const matcher = new RegExp(METHOD_START.source, 'g');
  let match;
  while ((match = matcher.exec(code)) !== null) {
    const bodyStart = match.index + match[0].length;
    const bodyEnd = code.indexOf('}', bodyStart);
    const body =
      bodyEnd === -1
        ? code.slice(bodyStart, bodyStart + 200)
        : code.slice(bodyStart, bodyEnd);

    let state = 'drift';
    if (PATCHED_BODY.test(body)) state = 'patched';
    else if (BUGGY_CALL.test(body)) state = 'buggy';

    states.push({ state, body: body.trim().slice(0, 120) });
  }
  return states;
}

const handlers = findHandlerFiles(serverFunctionsDir);
if (handlers.length === 0) {
  console.error(
    `patch-opennext-middleware-manifest: no handler.mjs under ${serverFunctionsDir}; run pnpm build:cloudflare first.`
  );
  process.exit(1);
}

let patchedCount = 0;
let alreadyPatchedCount = 0;
let notApplicableCount = 0;

for (const handler of handlers) {
  const original = fs.readFileSync(handler, 'utf8');
  const relative = path.relative(process.cwd(), handler);
  const states = analyzeHandler(original);
  const drift = states.filter((entry) => entry.state === 'drift');
  const buggy = states.filter((entry) => entry.state === 'buggy');

  if (drift.length > 0) {
    console.error(
      `patch-opennext-middleware-manifest: unrecognized getMiddlewareManifest() body in ${relative}: ${JSON.stringify(
        drift[0].body
      )}`
    );
    console.error(
      'The OpenNext output changed; verify the bundle manually, then update this script or the @opennextjs/cloudflare version.'
    );
    process.exit(1);
  }

  if (buggy.length === 0) {
    if (states.length > 0) {
      alreadyPatchedCount += 1;
      console.log(
        `patch-opennext-middleware-manifest: ${relative} already patched, nothing to do`
      );
      continue;
    }
    if (!original.includes(MANIFEST_REFERENCE)) {
      notApplicableCount += 1;
      console.log(
        `patch-opennext-middleware-manifest: getMiddlewareManifest call site not found in ${relative} (bug not applicable), nothing to do`
      );
      continue;
    }
    console.error(
      `patch-opennext-middleware-manifest: ${relative} references ${MANIFEST_REFERENCE} but no getMiddlewareManifest() definition was found.`
    );
    console.error(
      'The OpenNext output changed; verify the bundle manually, then update this script or the @opennextjs/cloudflare version.'
    );
    process.exit(1);
  }

  const patchedCode = original.replace(BUGGY_METHOD, PATCHED_METHOD);
  const remaining = analyzeHandler(patchedCode);
  if (
    patchedCode === original ||
    remaining.some((entry) => entry.state !== 'patched')
  ) {
    console.error(
      `patch-opennext-middleware-manifest: could not rewrite getMiddlewareManifest in ${relative}.`
    );
    console.error(
      'The OpenNext output changed; update this script or the @opennextjs/cloudflare version.'
    );
    process.exit(1);
  }

  fs.writeFileSync(handler, patchedCode);
  patchedCount += 1;
  console.log(
    `patch-opennext-middleware-manifest: patched ${relative} (getMiddlewareManifest -> return null)`
  );
}

console.log(
  `patch-opennext-middleware-manifest: ${patchedCount} handler(s) patched, ${alreadyPatchedCount} already patched, ${notApplicableCount} not applicable, ${handlers.length} checked`
);
