// Stored states: snapshots of the fields and output, shown as numbered thumbnails. A state's
// values live in localStorage (small JSON); its images (the output PNG and the two
// screenshots) live in IndexedDB beside the uploaded backgrounds.

export interface StoredState<Workspace> {
  id: string;
  savedAt: number;
  updatedAt: number;
  workspace: Workspace;
}

export type StateImagePart = "output" | "before" | "after";

const STATES_KEY = "stat-anvil-states-v1";

export const stateImageKey = (id: string, part: StateImagePart) => `state:${id}:${part}`;

export const newStateId = () => `state-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export function loadStates<Workspace>(): StoredState<Workspace>[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STATES_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((candidate): candidate is StoredState<Workspace> =>
      typeof candidate === "object" && candidate !== null &&
      typeof (candidate as StoredState<Workspace>).id === "string" &&
      typeof (candidate as StoredState<Workspace>).workspace === "object");
  } catch {
    return [];
  }
}

/** Saves the states in order; false when storage refused (full or blocked). */
export function saveStates<Workspace>(states: StoredState<Workspace>[]): boolean {
  try {
    localStorage.setItem(STATES_KEY, JSON.stringify(states));
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves the item at `from` so it lands before the item that was at `before` (or at the end
 * when `before` is the list's length). Returns a new list.
 */
export function moveItem<T>(items: readonly T[], from: number, before: number): T[] {
  if (from < 0 || from >= items.length) return [...items];
  const result = [...items];
  const [item] = result.splice(from, 1);
  const target = Math.max(0, Math.min(result.length, before > from ? before - 1 : before));
  result.splice(target, 0, item!);
  return result;
}
