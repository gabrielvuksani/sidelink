import { api } from './api';

/** True when nobody is signed in here any more. Without an answer the session goes on. */
export async function signOut(): Promise<boolean> {
  try {
    await api.logout();
    return true;
  } catch (cause: unknown) {
    return (cause as { status?: number } | null)?.status === 401;
  }
}
