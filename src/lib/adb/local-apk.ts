import { userScopedDevice } from "./android-user";
import type { DeviceTransport } from "./transport";

/** Android's existing streaming installer validates the manifest and signature. */
export async function installLocalApk(
  device: DeviceTransport, file: File, user: number, signal?: AbortSignal, onInstalled?: () => void,
): Promise<void> {
  signal?.throwIfAborted();
  if (!(file instanceof File) || !/\.apk$/i.test(file.name) || file.size < 4) {
    throw new Error("Choose a non-empty APK file. Split APK archives are not supported.");
  }
  const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
    throw new Error(`${file.name} is not an APK ZIP file.`);
  }
  const scoped = userScopedDevice(device, user, signal);
  await scoped.install(file, user, undefined, { grantRuntimePermissions: false, onInstalled });
}
