test('crypto.subtle is available in tests', () => {
  expect(globalThis.crypto?.subtle).toBeDefined();
});

export {};
