/*
 * How the server was installed (MGMT_INSTALL), and the commands its texts name: "docker" (docker-compose.yml, the
 * default) or "deb" (the Debian package segap-mgmt: systemd units, /usr/sbin/segap-mgmt). The server tells the web UI
 * with GET /setup/status, which says nothing for Docker.
 */
import { CONSOLE_LINK_COMMAND, CONSOLE_START } from "./tailscale.js";

export type InstallKind = "docker" | "deb";

export interface InstallTexts {
  /** The computer the server runs on, where these commands are typed. */
  host: string;
  /** What runs tailscaled ("the Tailscale container is not answering"). */
  tailscaled: string;
  /** Makes the local console reachable, typed before its link is opened. */
  consoleStart: string;
  /** Prints the local console's link with the current console code. */
  consoleLink: string;
  /** Starts everything again. */
  restart: string;
  /** The file with the server's settings. */
  settingsFile: string;
  /** The logs of the server, of tailscaled and of tshelper. */
  serverLog: string;
  tailscaleLog: string;
  helperLog: string;
  /** What logs a logged-out server in again when its page is out of reach, as the middle of a sentence. */
  loginAgain: string;
}

const DEB_LINK = `sudo journalctl -u segap-mgmt | grep -o 'http://[^ "]*#code=[^ "]*' | tail -n 1`;

export const INSTALL_TEXTS: Readonly<Record<InstallKind, InstallTexts>> = {
  docker: {
    host: "the Docker host",
    tailscaled: "the Tailscale container",
    consoleStart: CONSOLE_START,
    consoleLink: CONSOLE_LINK_COMMAND,
    restart: "docker compose up -d",
    settingsFile: ".env",
    serverLog: "docker compose logs server",
    tailscaleLog: "docker compose logs tailscale",
    helperLog: "docker compose logs tshelper",
    loginAgain: `use the login link in docker compose logs tailscale, open the local console (${CONSOLE_START}, then the link from ${CONSOLE_LINK_COMMAND})`,
  },
  deb: {
    host: "the server's computer",
    tailscaled: "the server's Tailscale",
    // it always listens there, on loopback only: another computer reaches it through ssh
    consoleStart: "ssh -L 8081:127.0.0.1:8081 USER@SERVER",
    consoleLink: DEB_LINK,
    restart: "sudo segap-mgmt restart",
    settingsFile: "/etc/segap-mgmt/server.env",
    serverLog: "sudo journalctl -u segap-mgmt",
    tailscaleLog: "sudo journalctl -u segap-mgmt-tailscaled",
    helperLog: "sudo journalctl -u segap-mgmt-tshelper",
    loginAgain: "run sudo segap-mgmt setup on the server's computer and open the login link it prints",
  },
};

/** The texts for [kind]; anything else counts as Docker. */
export const installTexts = (kind: InstallKind | null | undefined): InstallTexts => INSTALL_TEXTS[kind === "deb" ? "deb" : "docker"];

/** What the local console answers, and the page shows, without the current console code. */
export const consoleCodeMessage = (kind?: InstallKind): string =>
  `The console code is missing or out of date: run ${installTexts(kind).consoleLink} and open the link it prints.`;
