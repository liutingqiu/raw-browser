/** Shared, immutable native-bridge routing identity. */
export type BridgeTarget = Readonly<{
  token: string;
  port: number;
  browser: "edge" | "chrome";
  configPath: string;
  profileId?: string;
  email?: string;
  bridgeEpoch?: string;
  requestedAccount?: string;
}>;
export type BridgeVersion = Readonly<Record<string, unknown>>;
export function resolveBridgeConfig(options?: {
  browser?: "edge" | "chrome";
  env?: NodeJS.ProcessEnv;
}): BridgeTarget;
export function validateBridgeTarget(target: BridgeTarget, version: BridgeVersion): BridgeTarget;
export function hasManagedDraft(version?: BridgeVersion): boolean;
