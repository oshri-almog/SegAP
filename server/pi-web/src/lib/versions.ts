/* Versions of SegAP, such as 1.0.1-1. */

const parts = (v: string) => v.split(/[.-]/).map(Number);

/** Whether [a] is newer than [b] (segapd's remoteup.Newer). */
export function newer(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return x.length > y.length;
}
