/* segapd's log: "2026-12-29 10:00:00 what happened". */
import { matchesQuery } from "@web/lib/sort";

export interface LogEntry {
  time: string;
  text: string;
  problem: boolean;
}

const LINE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) ([\s\S]*)$/;
/** Words with which segapd reports that something went wrong. */
const PROBLEM = /\b(fail(s|ed|ure)?|errors?|can't|couldn't|cannot|refused?|denied|timeout|timed out|suspended|deaf|undone|rolling back|rolled back|not (running|up|applied|set up)|lost|gone|panic|warning)\b/i;

export function parseLog(lines: readonly string[]): LogEntry[] {
  return lines.map((line) => {
    const m = LINE.exec(line);
    const text = m ? m[2]! : line;
    // what is over again is no problem, and neither is the command that clears an old one
    return { time: m ? m[1]! : "", text, problem: PROBLEM.test(text.replace("systemctl reset-failed", "")) && !/no longer suspended/i.test(text) };
  });
}

export const findEntries = (entries: readonly LogEntry[], query: string, problems: boolean): LogEntry[] =>
  entries.filter((e) => (!problems || e.problem) && matchesQuery(query, e.text, e.time));
