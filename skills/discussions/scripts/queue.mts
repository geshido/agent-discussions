// All state operations in a process use the canonical working directory as their key.
const pending = new Map<string, Promise<unknown>>();

export async function serialize<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const running = (pending.get(directory) ?? Promise.resolve()).then(operation);
  const settled = running.then(() => undefined, () => undefined);
  pending.set(directory, settled);
  try {
    return await running;
  } finally {
    if (pending.get(directory) === settled) pending.delete(directory);
  }
}
