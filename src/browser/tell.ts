/**
 * Calls a listener of the page's own. When it throws, that is reported as any
 * uncaught error is, and what called it goes on: the next listener hears too.
 * False when it threw.
 */
export function tell<Told extends unknown[]>(listener: (...told: Told) => void, ...told: Told): boolean {
  try {
    listener(...told);
    return true;
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
    return false;
  }
}
