/* Roles: viewer < operator < admin (each includes the ones before it). */
import type { Role, User } from "@segap/shared";
import { useMe } from "../api/hooks";

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export function atLeast(user: Pick<User, "role"> | null | undefined, role: Role): boolean {
  if (!user) return false;
  return RANK[user.role] >= RANK[role];
}

export const ROLE_LABELS: Record<Role, string> = { viewer: "Viewer", operator: "Operator", admin: "Admin" };

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  viewer: "Sees everything except secrets",
  operator: "Viewer + changes configuration, runs diagnostics, starts/stops hotspots, reboots boards",
  admin: "Operator + secrets, users, enrollment, phones and server settings",
};

export function useRole() {
  const me = useMe();
  const user = me.data ?? null;
  return {
    user,
    isOperator: atLeast(user, "operator"),
    isAdmin: atLeast(user, "admin"),
  };
}
