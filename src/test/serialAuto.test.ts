// Serial must never pop Chrome's port picker by itself, and a granted port must not
// grab the robot on page load unless the user's own last choice was serial.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { autoConnect } from '../app/connection';
import { SerialTransport } from '../transport/SerialTransport';

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('serial without a click', () => {
  it('autoConnect does nothing unless the user last picked serial', async () => {
    const getPorts = vi.fn(async () => [{}]);
    vi.stubGlobal('navigator', { ...navigator, serial: { getPorts, requestPort: vi.fn() } });
    expect(await autoConnect()).toBe(false);
    expect(getPorts).not.toHaveBeenCalled();
  });

  it('no remembered port + no user gesture: throws instead of opening the picker', async () => {
    const requestPort = vi.fn();
    vi.stubGlobal('navigator', {
      ...navigator,
      userActivation: { isActive: false },
      serial: { getPorts: async () => [], requestPort },
    });
    const t = new SerialTransport() as unknown as { openTransport(): Promise<void> };
    await expect(t.openTransport()).rejects.toThrow('Kabel USB');
    expect(requestPort).not.toHaveBeenCalled();
  });
});
