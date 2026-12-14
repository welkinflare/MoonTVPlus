import { webcrypto } from 'node:crypto';
import '@testing-library/jest-dom/extend-expect';

// jsdom does not expose WebCrypto's subtle API, which the auth/secret code uses.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
  });
}

// Allow router mocks.
// eslint-disable-next-line no-undef
jest.mock('next/router', () => require('next-router-mock'));
