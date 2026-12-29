/* The rule for the web page's password (linux/roothelper CheckRule), so that a mistake shows before it is sent. */

export const MIN = 10;
const MAX = 128;

/** What is wrong with a new password, typed twice; null: nothing. */
export function passwordProblem(password: string, again: string): string | null {
  if (/[^ -~]/.test(password)) return "Use English letters, digits and signs only.";
  if (password.length < MIN) return `Use at least ${MIN} characters.`;
  if (password.length > MAX) return `Use at most ${MAX} characters.`;
  if (password !== again) return "The two passwords are not the same.";
  return null;
}
