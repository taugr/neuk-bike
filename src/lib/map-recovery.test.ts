import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMapRecovery, watchMapStartup } from './map-recovery';

describe('map recovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('only recovers after 20 continuous foreground seconds and cancels on cleanup', () => {
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible',
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', new EventTarget());
    const recover = vi.fn();
    const dispose = watchMapStartup(recover);
    vi.advanceTimersByTime(19_000);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60_000);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(19_000);
    expect(recover).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(recover).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('pageshow'));
    vi.runAllTimers();
    expect(recover).toHaveBeenCalledTimes(1);
    dispose();
    const cancel = watchMapStartup(recover);
    cancel();
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.runAllTimers();
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('coalesces tile failures and bounds retries during a provider outage', async () => {
    const recover = vi.fn().mockRejectedValue(new Error('unreachable'));
    const recovery = createMapRecovery({ canRecover: () => true, recover });
    for (let i = 0; i < 20; i++) recovery.fail();
    await vi.runAllTimersAsync();
    expect(recover).toHaveBeenCalledTimes(3);
    recovery.resume();
    await vi.runAllTimersAsync();
    expect(recover).toHaveBeenCalledTimes(6);
    recovery.dispose();
  });

  it('waits for a visible online page and does not reload a healthy map on resume', async () => {
    let available = false;
    const recover = vi.fn().mockResolvedValue(undefined);
    const recovery = createMapRecovery({
      canRecover: () => available,
      recover,
    });
    recovery.fail();
    await vi.runAllTimersAsync();
    expect(recover).not.toHaveBeenCalled();
    available = true;
    recovery.resume();
    await vi.runAllTimersAsync();
    expect(recover).toHaveBeenCalledTimes(1);
    recovery.resume();
    await vi.runAllTimersAsync();
    expect(recover).toHaveBeenCalledTimes(1);
    recovery.dispose();
  });

  it('retains failures that arrive while a style recovery is running', async () => {
    let finish: () => void = () => {};
    const recover = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = createMapRecovery({ canRecover: () => true, recover });
    recovery.fail();
    await vi.advanceTimersByTimeAsync(2_000);
    recovery.fail();
    recovery.resume();
    expect(recover).toHaveBeenCalledTimes(1);
    finish();
    await vi.runAllTimersAsync();
    expect(recover).toHaveBeenCalledTimes(2);
    recovery.dispose();
  });

  it('cancels scheduled retries and aborts an in-flight request on disposal', async () => {
    let signal: AbortSignal | undefined;
    const recover = vi.fn(async (value: AbortSignal) => {
      signal = value;
    });
    const recovery = createMapRecovery({ canRecover: () => true, recover });
    recovery.fail();
    await vi.runAllTimersAsync();
    recovery.fail();
    recovery.dispose();
    await vi.runAllTimersAsync();
    expect(signal?.aborted).toBe(true);
    expect(recover).toHaveBeenCalledTimes(1);
  });
});
