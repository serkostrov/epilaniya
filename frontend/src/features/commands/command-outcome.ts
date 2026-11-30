/** A disposed form cannot settle an operation belonging to a later context. */
export async function currentCommandOutcome<T>(
  execute: () => Promise<T>,
  isCurrent: () => boolean,
): Promise<T | null> {
  if (!isCurrent()) return null;
  try {
    const outcome = await execute();
    return isCurrent() ? outcome : null;
  } catch (error) {
    if (!isCurrent()) return null;
    throw error;
  }
}
