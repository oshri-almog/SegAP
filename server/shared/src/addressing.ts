/*
 * The address plan (ADDRESS-PLAN.md): every SegAP network gets a subnet no other SegAP network uses, from the
 * server's pool (a block per device). The API's bodies and answers, and the configuration key devices keep.
 */
import { z } from "zod";

/** The capability (hello `caps`) of a SegAP device that keeps `addressing` and takes new networks from its block. */
export const CAP_ADDRESSING = "addressing";

export const DEFAULT_ADDRESS_POOL = "10.192.0.0/12";

/** The configuration key (top level) of a device whose networks the server numbers. */
export interface AddressingKey {
  managed: true;
  block: string;
  prefix: number;
}

const cidr = z.string().regex(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/(?:[89]|1\d|2[01])$/, "a pool like 10.192.0.0/12 (a /8 to a /21)");

export const addressPlanPutSchema = z.object({ enabled: z.boolean(), pool: cidr }).strict();
export const renumberSchema = z.object({ deviceId: z.string().uuid().optional() }).strict();

export interface AddressPlanSettings {
  enabled: boolean;
  pool: string;
  blockPrefix: number;
}

export interface AddressPlanNetwork {
  id: string;
  name: string;
  cidr: string | null;
  enabled: boolean;
  /** ESP32 devices: its subnets on further radios and ports, which the device picked and reported. */
  segments?: { on: string; cidr: string }[];
  issues: string[];
}

export interface AddressPlanDevice {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  block: string | null;
  /** The device keeps `addressing` (cap) and takes new networks from its block itself. */
  managesItself: boolean;
  networks: AddressPlanNetwork[];
  /** What is wrong beside its networks: a HaLow board shared with the tailnet has the address of one on another device. */
  issues?: string[];
}

export interface AddressPlanView {
  settings: AddressPlanSettings;
  devices: AddressPlanDevice[];
  /** Networks with a problem (outside their block, overlapping another SegAP network), and shared boards with one. */
  issues: number;
}

export interface RenumberResult {
  devices: {
    deviceId: string;
    name: string;
    result: "renumbered" | "unchanged" | "pending" | "failed";
    moves: { groupId: string; name: string; from: string | null; to: string }[];
    message: string | null;
  }[];
  /** The access policy was applied again (its shares and grants name subnets). */
  policyReapplied: boolean;
}
