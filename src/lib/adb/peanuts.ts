import { readAndroidPackage } from "./android-package";
import { withAndroidUiDump } from "./android-ui-dump";
import { readAndroidUser, primaryStorageForUser, userScopedDevice } from "./android-user";
import { keepDeviceAwake } from "./device-keep-awake";
import { withAwakeDevice } from "./device-awake";
import { selectAndroidDocument } from "./android-document-picker";
import { prepareEmulatorSupport } from "./emulator-support";
import { emulatorNodeVisible, tapEmulatorNode, waitEmulatorUi, type EmulatorUiContext } from "./emulator-ui";
import type { AndroidUiNode, AndroidUiSnapshot } from "./android-ui";
import { prepareEmulatorFolders } from "./media-store";
import { PEANUTS_PACKAGE, peanutsControl, type PeanutsStatus } from "./peanuts-control";
import { shellCommand, type DeviceTransport } from "./transport";
import { workspacePaths } from "./workspace";
import type { EmulatorConfigurationOptions } from "./emulator-configuration-types";

// Peanuts Native has no string resources or view IDs for these screens and is
// English-only, so its fixed English labels are the only stable selectors.
const LABELS = {
  addFolder: "Add folder", gameFolderKind: "Games", keys: "Keys", firmware: "Firmware", zipFile: "Zip file",
} as const;

export interface PeanutsConfigurationResult {
  keys: "accepted" | "missing" | "unverified";
  firmware: "accepted" | "missing" | "unverified";
  library: "accepted" | "unverified";
  contentVerified: boolean;
}

function isPeanuts(snapshot: AndroidUiSnapshot): boolean {
  return snapshot.component.startsWith(`${PEANUTS_PACKAGE}/`);
}

function dialog(snapshot: AndroidUiSnapshot): boolean {
  return snapshot.nodes.some((node) => node.resourceId === "android:id/buttonPanel");
}

function dialogText(snapshot: AndroidUiSnapshot): string {
  return snapshot.nodes.filter((node) => node.text && node.className === "android.widget.TextView").map((node) => node.text).join(" ");
}

function label(snapshot: AndroidUiSnapshot, text: string): AndroidUiNode | undefined {
  const matches = snapshot.nodes.filter((node) => node.text === text && node.className === "android.widget.TextView");
  if (matches.length > 1) throw new Error(`Peanuts Native's ${text} control is ambiguous.`);
  return matches[0] && emulatorNodeVisible(snapshot, matches[0]) ? matches[0] : undefined;
}

/** The value line under a Settings row title: the row's next text node. */
function rowValue(snapshot: AndroidUiSnapshot, title: AndroidUiNode): string | undefined {
  const index = snapshot.nodes.indexOf(title);
  const next = snapshot.nodes[index + 1];
  return next && next.parent === title.parent ? next.text : undefined;
}

async function tapLabel(context: EmulatorUiContext, text: string, inDialog: boolean): Promise<void> {
  const snapshot = await waitEmulatorUi(context, (value) => isPeanuts(value) && dialog(value) === inDialog && label(value, text) ? value : undefined);
  const node = label(snapshot, text);
  if (!node) throw new Error(`Peanuts Native's ${text} control is unavailable.`);
  await tapEmulatorNode(context, snapshot, node);
}

async function tapDialogButton(context: EmulatorUiContext, resourceId: string): Promise<void> {
  const snapshot = await waitEmulatorUi(context, (value) => {
    const buttons = value.nodes.filter((node) => node.resourceId === resourceId && node.enabled);
    return isPeanuts(value) && buttons.length === 1 ? value : undefined;
  });
  const button = snapshot.nodes.find((node) => node.resourceId === resourceId);
  if (!button) throw new Error("Peanuts Native's dialog action is unavailable.");
  await tapEmulatorNode(context, snapshot, button);
}

/** Wait for a Settings row to settle; a dialog over Settings is the app's refusal. */
async function waitRow(context: EmulatorUiContext, title: string, settled: (value: string) => boolean | undefined, timeoutMs?: number): Promise<void> {
  await waitEmulatorUi(context, (snapshot) => {
    if (!isPeanuts(snapshot)) return undefined;
    if (dialog(snapshot)) throw new Error(`Peanuts Native rejected the ${title.toLowerCase()}. ${dialogText(snapshot)}`);
    const node = label(snapshot, title);
    const value = node ? rowValue(snapshot, node) : undefined;
    return value === undefined ? undefined : settled(value);
  }, timeoutMs);
}

async function addGameFolder(context: EmulatorUiContext, directory: string): Promise<void> {
  await prepareEmulatorFolders(context.device, context.user, [directory], context.signal);
  await peanutsControl(context, "nav", { to: "settings", section: "Library" });
  await tapLabel(context, LABELS.addFolder, false);
  await tapLabel(context, LABELS.gameFolderKind, true);
  await selectAndroidDocument(context, PEANUTS_PACKAGE, directory, true);
  // The Add sheet reopens with the added folder; Done closes it.
  await tapDialogButton(context, "android:id/button1");
}

async function importFile(context: EmulatorUiContext, kind: "keys" | "firmware", path: string, bytes: number): Promise<void> {
  await peanutsControl(context, "nav", { to: "settings", section: "Console" });
  if (kind === "keys") {
    await tapLabel(context, LABELS.keys, false);
    await tapDialogButton(context, "android:id/button1");
  } else {
    await tapLabel(context, LABELS.firmware, false);
    await tapLabel(context, LABELS.zipFile, true);
  }
  await selectAndroidDocument(context, PEANUTS_PACKAGE, path);
  if (kind === "keys") {
    await waitRow(context, LABELS.keys, (value) => value.startsWith(`prod.keys is in the app (${bytes} bytes)`) || undefined);
    return;
  }
  // The importer reads the fonts in the background and then names the zip it read.
  await waitRow(context, LABELS.firmware, (value) => {
    if (value.startsWith("Firmware not added")) throw new Error(`Peanuts Native rejected the firmware. ${value}`);
    return value === `Firmware added from ${path}` || undefined;
  }, 300_000);
}

function result(status: PeanutsStatus, directory: string): PeanutsConfigurationResult {
  return {
    keys: status.keys ? "accepted" : "missing",
    firmware: status.firmware ? "accepted" : "missing",
    library: status.gameFolders.includes(directory) ? "accepted" : "unverified",
    contentVerified: false,
  };
}

async function runPeanuts<T>(device: DeviceTransport, options: EmulatorConfigurationOptions, run: (context: EmulatorUiContext) => Promise<T>): Promise<T> {
  const user = await readAndroidUser(device, options.signal);
  const scoped = userScopedDevice(device, user, options.signal);
  if (!await readAndroidPackage(scoped, PEANUTS_PACKAGE, user, options.signal)) throw new Error("Install Peanuts Native before configuring it.");
  const lease = await keepDeviceAwake(scoped, user, { signal: options.signal, log: options.log });
  try {
    return await withAwakeDevice(scoped, user, { signal: options.signal, onUnlockRequired: options.onUnlockRequired }, (ensureUnlocked) =>
      withAndroidUiDump(scoped, options.signal, () => run({ device: scoped, user, signal: options.signal, ensureUnlocked })));
  } finally {
    await lease.release();
  }
}

/** Import user-selected keys and firmware and connect the Switch folder through Peanuts Native's own Settings. */
export async function configurePeanuts(device: DeviceTransport, files: readonly File[], options: EmulatorConfigurationOptions = {}): Promise<PeanutsConfigurationResult> {
  return runPeanuts(device, options, async (context) => {
    options.onStatus?.("Preparing Peanuts Native's support files…");
    const { inputs, directory: staging } = await prepareEmulatorSupport(context.device, context.user, "switch", files, options);
    const directory = `${workspacePaths(primaryStorageForUser(context.user), options.folders).roms}/switch`;
    // Peanuts Native reads games, keys and firmware by path and asks for this access itself.
    const access = await context.device.shell(shellCommand("appops", "set", "--user", String(context.user), PEANUTS_PACKAGE, "MANAGE_EXTERNAL_STORAGE", "allow"));
    if (access.trim()) throw new Error(`Android could not allow Peanuts Native's file access. ${access.trim()}`);
    const status = await peanutsControl(context, "status");
    if (!status.gameFolders.includes(directory)) {
      options.onStatus?.("Connecting Peanuts Native to the Switch game folder…");
      await addGameFolder(context, directory);
    }
    // The importer reads firmware with the keys, so keys go first.
    for (const input of inputs) {
      options.onStatus?.(`Importing ${input.file.name} in Peanuts Native…`);
      await importFile(context, input.kind, `${staging}/${input.file.name}`, input.file.size);
    }
    return result(await peanutsControl(context, "status"), directory);
  });
}

export async function verifyPeanuts(device: DeviceTransport, options: EmulatorConfigurationOptions = {}): Promise<PeanutsConfigurationResult> {
  options.onStatus?.("Checking Peanuts Native's keys, firmware and game folder…");
  return runPeanuts(device, options, async (context) => {
    const directory = `${workspacePaths(primaryStorageForUser(context.user), options.folders).roms}/switch`;
    return result(await peanutsControl(context, "status"), directory);
  });
}
