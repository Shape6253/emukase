import { primaryStorageForUser, readAndroidUser, userScopedDevice } from "./android-user";
import { shellCommand, type DeviceTransport } from "./transport";

export interface DeviceStorage {
  internal: string;
  sdCard?: string;
  sdCardDetection: "available" | "unavailable";
}

export function validateDirectoryPath(path: string): void {
  if (!path.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(path)
    || path !== "/" && path.slice(1).split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Enter an absolute Android folder path without trailing slashes or parent segments.");
  }
}

/** General file browsing must not inherit the ROM workspace's naming rules. */
export function sharedStorageRelativeDirectory(path: string, user: number): string {
  validateDirectoryPath(path);
  const root = primaryStorageForUser(user);
  if (!path.startsWith(`${root}/`)) {
    throw new Error("MediaStore requires a folder in the selected Android profile's internal storage.");
  }
  return path.slice(root.length + 1);
}

/** Only mounted SD disks count; USB drives and adopted private volumes do not. */
export function sdCardFromStorageDump(output: string): string | undefined {
  const blocks = output.split(/(?=^\s*(?:DiskInfo|VolumeInfo)\{)/m);
  const disks = new Set<string>();
  for (const block of blocks) {
    const id = /^\s*DiskInfo\{([^}]+)\}/.exec(block)?.[1];
    const flags = /\bflags=([^\s]+)/.exec(block)?.[1]?.split("|") ?? [];
    if (id && flags.includes("SD")) disks.add(id);
  }
  for (const block of blocks) {
    if (!/^\s*VolumeInfo\{/.test(block) || !/\btype=PUBLIC\b/.test(block)
      || !/\bstate=MOUNTED(?:_READ_ONLY)?\b/.test(block)) continue;
    const disk = /\bdiskId=([^\s]+)/.exec(block)?.[1];
    const path = /(?:^|\s)path=(\/storage\/[A-Za-z0-9-]+)(?=\s|$)/.exec(block)?.[1];
    if (disk && disks.has(disk) && path) return path;
  }
  return undefined;
}

export async function readDeviceStorage(device: DeviceTransport, signal?: AbortSignal): Promise<DeviceStorage> {
  const user = await readAndroidUser(device, signal);
  const internal = primaryStorageForUser(user);
  const scoped = userScopedDevice(device, user, signal);
  try {
    const output = await scoped.shell(shellCommand("dumpsys", "mount"));
    if (!/\b(?:Disks:|Volumes:|DiskInfo\{|VolumeInfo\{)/.test(output)) {
      return { internal, sdCardDetection: "unavailable" };
    }
    return { internal, sdCard: sdCardFromStorageDump(output), sdCardDetection: "available" };
  } catch {
    signal?.throwIfAborted();
    return { internal, sdCardDetection: "unavailable" };
  }
}

/** Recursive operations cannot target a storage root, system tree, or another profile. */
export function isSharedStorageChild(path: string, internal: string): boolean {
  return path.startsWith(`${internal}/`)
    || /^\/storage\/(?!emulated\/|self\/)[A-Za-z0-9-]+\/.+/.test(path);
}
