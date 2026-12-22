/*
 * What tshelper and the server exchange: tailscaled's status and whois answers (as LocalAPI returns them,
 * passed through by the helper), the result of an auth-key login, how long the helper takes to answer, and the
 * redaction both apply to anything they log or put in an error. No imports: the helper (root, tools/tshelper.ts) loads only node built-ins and
 * the files of this folder it needs.
 */

/** A machine in `status` (`Self`, or a value of `Peer`): ipnstate.PeerStatus, the fields SegAP reads. */
export interface PeerStatus {
  /** The stable node ID (the Tailscale API's nodeId); "" while logged out. */
  ID: string;
  PublicKey: string;
  HostName: string;
  /** The MagicDNS name with a trailing dot ("segap-mgmt.tail1234.ts.net."). */
  DNSName: string;
  OS: string;
  TailscaleIPs: string[] | null;
  Online: boolean;
  Active?: boolean;
  /** Only meaningful while offline; "0001-01-01T00:00:00Z" otherwise. */
  LastSeen?: string;
  /** Absent when key expiry is off. */
  KeyExpiry?: string;
  Expired?: boolean;
  Tags?: string[];
  UserID?: number;
  /** The DERP region. */
  Relay?: string;
  /** A peer relay's ip:port:vni. */
  PeerRelay?: string;
  /** The direct address in use; "" when relayed or idle. */
  CurAddr?: string;
  Created?: string;
  ShareeNode?: boolean;
  /** Self only: the node's capabilities and node attributes ("https", "funnel", the funnel-ports URL...) as keys. */
  CapMap?: Record<string, unknown> | null;
  /** Self only, older form of CapMap. */
  Capabilities?: string[] | null;
}

/** LocalAPI `GET status` (ipnstate.Status), the fields SegAP reads. */
export interface IpnStatus {
  Version: string;
  /** NoState, NeedsLogin, NeedsMachineAuth, Stopped, Starting, Running or InUseOtherUser. */
  BackendState: string;
  /** Non-empty while a login link is pending. */
  AuthURL?: string;
  /** Absent (false) on a new state volume or after a logout from the command line. */
  HaveNodeKey?: boolean;
  TailscaleIPs: string[] | null;
  Self?: PeerStatus;
  Health?: string[] | null;
  CertDomains?: string[] | null;
  MagicDNSSuffix?: string;
  CurrentTailnet?: { Name: string; MagicDNSSuffix: string } | null;
  /** Keyed by node key; only the peers in this node's netmap (the ACLs filter it). */
  Peer?: Record<string, PeerStatus> | null;
  User?: Record<string, { LoginName: string; DisplayName: string }> | null;
}

/** LocalAPI `GET whois?addr=` (apitype.WhoIsResponse), the fields SegAP reads. */
export interface WhoIs {
  Node: { StableID: string; Name: string; Addresses: string[]; Hostinfo?: { Hostname?: string; OS?: string } };
  UserProfile?: { LoginName: string };
}

/**
 * The helper's answer to an auth-key login. ok: logged in, or waiting for approval in the admin console.
 * restarted: the Tailscale container went away during the login (a refused key makes containerboot exit).
 */
export type KeyLoginResult =
  | { ok: true; state: "Running" | "NeedsMachineAuth" }
  | { ok: false; restarted: boolean; message: string };

/** tshelper's answer to POST /v1/funnel/on and /v1/funnel/off. changed: the serve configuration was written. */
export interface FunnelChange {
  state: "on" | "off";
  changed: boolean;
  /** On: the public enrollment URL. */
  url?: string;
}

/**
 * How long tshelper takes at most to answer a request (helper.ts): a read, a change, an auth-key login. A
 * tailscaled that has not answered by then is a 503 tailscaled (detail "timeout"). The server waits longer
 * (helperclient.ts), so a stuck tailscaled shows as the tailscale container not answering, never as tshelper.
 */
export const HELPER_ANSWER_MS: HelperLimits = { read: 4_000, change: 8_000, keyLogin: 40_000 };
export type HelperLimits = Readonly<Record<"read" | "change" | "keyLogin", number>>;

/**
 * Hides Tailscale keys and secrets (tskey-auth-..., tskey-client-..., tskey-api-...) and login links in text
 * that goes to a log, an audit row or an error message. The UI gets the real login link from the status.
 */
export function redactSecrets(s: string): string {
  return s
    .replace(/tskey-[a-z]+-[A-Za-z0-9-]+/g, "tskey-…")
    .replace(/(https:\/\/login\.tailscale\.com\/a\/)\w+/g, "$1…");
}
