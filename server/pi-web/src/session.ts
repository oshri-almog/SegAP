import { createContext, useContext } from "react";
import type { Session } from "./types";

interface SessionValue {
  session: Session;
  /** Ends the session on the Pi and forgets everything here. */
  logout: () => Promise<void>;
}

export const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const s = useContext(SessionContext);
  if (!s) throw new Error("no session");
  return s;
}
