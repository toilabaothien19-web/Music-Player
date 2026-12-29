/**
 * "Add profile" from the profile sheet signs out to reach the sign-in screen;
 * this says that screen should open on the server list, not on the saved
 * profiles the person just came from, and remembers which profile to return to
 * when the user backs out without adding a new one.
 */
import type { Profile } from '@/store/auth';

let addProfile = false;
let returnProfile: Profile | null = null;

export function requestAddProfile(previous?: Profile | null): void {
  addProfile = true;
  returnProfile = previous ?? null;
}

/** Read once: the next visit to sign-in opens normally. */
export function consumeAddProfile(): boolean {
  const was = addProfile;
  addProfile = false;
  return was;
}

export function peekReturnProfile(): Profile | null {
  return returnProfile;
}

export function clearReturnProfile(): void {
  returnProfile = null;
}
