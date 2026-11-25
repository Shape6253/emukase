import { androidUserShellWithPaths, primaryStorageForUser, readAndroidUser, userScopedDevice } from "./android-user";
import { librarySystem } from "./library-systems";
import { cleanQueryOutput, contentCommand, hasContentCommand, mediaStorePathLiteral } from "./media-store";
import { shellCommand, shellLiteral, type DeviceTransport } from "./transport";
import { readAndroidSdk } from "./android-version";
import { workspacePaths, type LibraryFolderOptions } from "./workspace";
import { isSharedStorageChild, validateDirectoryPath } from "./device-storage";

export interface RomFileOptions {
  folders?: LibraryFolderOptions;
  signal?: AbortSignal;
}

interface RomFileContext {
  device: DeviceTransport;
  user: number;
  path: string;
  signal?: AbortSignal;
  directory?: boolean;
  deviceFile?: boolean;
}

async function deviceFileContext(device: DeviceTransport, path: string, signal?: AbortSignal, directory = false): Promise<RomFileContext> {
  validateDirectoryPath(path);
  const user = await readAndroidUser(device, signal);
  if (!isSharedStorageChild(path, primaryStorageForUser(user))) {
    throw new Error("Choose a file or folder inside the selected profile's internal or removable storage.");
  }
  return { device: userScopedDevice(device, user, signal), user, path, signal, directory, deviceFile: true };
}

interface RomRecord {
  id: string;
  path: string;
}

const FILES_URI = "content://media/external/file";

export function validateRomFilename(name: string): void {
  if (!name || name !== name.trim() || name === "." || name === ".." || name.toLowerCase() === ".nomedia"
    || /[\u0000-\u001f\u007f/\\"*:<>?|]/.test(name) || new TextEncoder().encode(name).length > 255) {
    throw new Error("Enter a valid file name of up to 255 UTF-8 bytes, without paths or control characters.");
  }
}

async function romFileContext(
  device: DeviceTransport, platformId: string, relativePath: string, options: RomFileOptions,
): Promise<RomFileContext> {
  const platform = librarySystem(platformId);
  if (!relativePath || /[\u0000-\u001f\u007f\\]/.test(relativePath)
    || relativePath.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Choose a file inside the selected platform's ROM folder.");
  }
  const user = await readAndroidUser(device, options.signal);
  const workspace = workspacePaths(primaryStorageForUser(user), options.folders);
  return {
    device: userScopedDevice(device, user, options.signal), user,
    path: `${workspace.roms}/${platform.id}/${relativePath}`, signal: options.signal,
  };
}

async function readRomRecord(context: RomFileContext, where: string): Promise<RomRecord | undefined> {
  const output = cleanQueryOutput(await contentCommand(context.device, context.user, [
    "query", "--projection", "_id:_data", "--where", `(${where}) AND (format IS NULL OR format != 12289)`,
  ], context.signal));
  if (output === "No result found.") return undefined;
  const match = /^Row: 0 _id=([1-9]\d{0,18}), _data=([^\r\n]+)$/.exec(output);
  if (!match?.[1] || !match[2]) throw new Error("Android did not confirm a unique ROM file. Refresh the library and try again.");
  return { id: match[1], path: match[2] };
}

export function deviceFileCanUseMediaStoreRename(path: string, user: number): boolean {
  // MediaStore would rewrite hidden names and parent folders with an underscore.
  return path.startsWith(`${primaryStorageForUser(user)}/`)
    && !path.split("/").some((part) => part.startsWith("."));
}

export async function deviceFileRenameUsesMediaStore(device: DeviceTransport, path: string, signal?: AbortSignal): Promise<boolean> {
  const context = await deviceFileContext(device, path, signal);
  return deviceFileCanUseMediaStoreRename(path, context.user)
    && await readAndroidSdk(context.device, signal) >= 30
    && await hasContentCommand(context.device, context.user, signal)
    && (await readRomRecord(context, `_data=${mediaStorePathLiteral(path)}`)) !== undefined;
}

async function runFileScript(context: RomFileContext, lines: readonly string[], args: readonly string[]): Promise<void> {
  const marker = `__emukase_rom_${crypto.randomUUID()}__`;
  const script = [...lines, `printf '%s\\n' ${shellCommand(marker)}`].join("\n");
  const command = shellCommand("sh", "-c", script, "sh");
  const output = (await androidUserShellWithPaths(context.device, command, ...args)).trim();
  if (output !== marker) throw new Error(output || "Android did not complete the ROM file operation.");
}

async function renameRecord(context: RomFileContext, record: RomRecord, name: string): Promise<RomRecord> {
  const destination = `${record.path.slice(0, record.path.lastIndexOf("/") + 1)}${name}`;
  // FUSE-created files can remain pending after their writer closes. Publish
  // the rename too, so Android does not hide it behind a .pending file name.
  await contentCommand(context.device, context.user, [
    "update", "--bind", `_display_name:s:${name}`, "--bind", "is_pending:i:0", "--where", `_data=${mediaStorePathLiteral(record.path)}`,
  ], context.signal, `${FILES_URI}/${record.id}`);
  const renamed = await readRomRecord(context, `_id=${record.id}`);
  if (renamed?.path !== destination) throw new Error("Android did not confirm the requested file name. Refresh the library before trying again.");
  return renamed;
}

async function renameCaseOnly(context: RomFileContext, record: RomRecord, name: string): Promise<void> {
  const originalName = record.path.slice(record.path.lastIndexOf("/") + 1);
  const extension = /\.[^.]+$/.exec(originalName)?.[0] ?? "";
  const temporaryName = `emukase-rename-${crypto.randomUUID()}${extension}`;
  const temporaryPath = `${record.path.slice(0, record.path.lastIndexOf("/") + 1)}${temporaryName}`;
  try {
    // MediaProvider can treat a change of case as an unchanged filesystem path.
    const temporary = await renameRecord(context, record, temporaryName);
    await renameRecord(context, temporary, name);
  } catch (error) {
    const cleanup = { ...context, device: context.device.restorationDevice ?? context.device, signal: undefined };
    try {
      const destination = `${record.path.slice(0, record.path.lastIndexOf("/") + 1)}${name}`;
      const current = await readRomRecord(cleanup, `_id=${record.id}`);
      if (!current || ![record.path, temporaryPath, destination].includes(current.path)) {
        throw new Error("The original ROM could not be located for restoration.");
      }
      if (current.path !== record.path) await renameRecord(cleanup, current, originalName);
    } catch (restoreError) {
      throw new Error("The rename stopped and the original file name could not be restored. Refresh the library before trying again.", {
        cause: new AggregateError([error, restoreError]),
      });
    }
    throw error;
  }
}

/** Direct operations must stay inside the selected ROM directory. Check $source before mutating it. */
function directFileGuard(directory = false): string[] {
  return [
    `if ! [ ${directory ? "-d" : "-f"} "$source" ] || [ -L "$source" ] || [ "$(readlink -f "$source")" != "$source" ]; then`,
    "printf '%s\\n' 'The file or folder is missing, inaccessible, or a symbolic link. Refresh and try again.'; exit 1",
    "fi",
  ];
}

function legacyMoveCheck(): string[] {
  // A directory found at the last moment is treated as a container by old mv.
  // Check identity to distinguish that from a successful rename of a directory
  // that already contained an entry with the same basename.
  return [
    `  if [ "$(stat -c %d:%i "$to" 2>/dev/null)" != "$source_identity" ]; then`,
    `    local nested="$to/\${from##*/}"`,
    `    if [ "$(stat -c %d:%i "$nested" 2>/dev/null)" != "$source_identity" ]; then`,
    "      printf '%s\\n' 'Android could not confirm the rename at the requested path. Refresh and check the destination folder.'",
    "      return 1",
    "    fi",
    `    if [ "$(readlink -f "$nested")" = "$nested" ] &&`,
    `      ! [ -e "$from" ] && ! [ -L "$from" ] &&`,
    // Using the original parent as the explicit container keeps the exact basename.
    `      mv -n "$nested" "\${from%/*}" 2>&1 &&`,
    `      [ "$(stat -c %d:%i "$from" 2>/dev/null)" = "$source_identity" ]; then`,
    "      printf '%s\\n' 'A folder appeared at the destination. The item was restored.'",
    "    else",
    `      printf 'A folder appeared at the destination and Android could not restore the item. Check %s.\\n' "$nested"`,
    "    fi",
    "    return 1",
    "  fi",
  ];
}

function moveFile(sdk: number, directory = false): string[] {
  // Stock Toybox only supports mv -T on Android 11 and newer.
  const legacy = sdk < 30;
  return [
    "move_rom() {",
    `  local from="$1" to="$2"`,
    `  if [ -e "$to" ] || [ -L "$to" ]; then`,
    "    printf '%s\\n' 'The destination already exists.'; return 1",
    "  fi",
    ...(legacy ? [
      "  local source_identity",
      `  source_identity=$(stat -c %d:%i "$from") || return 1`,
    ] : []),
    `  mv ${legacy ? "-n" : "-nT"} "$from" "$to" 2>&1 || return 1`,
    ...(legacy ? legacyMoveCheck() : []),
    `  if [ -e "$from" ] || [ -L "$from" ] || [ -L "$to" ] || ! [ ${directory ? "-d" : "-f"} "$to" ]; then`,
    "    printf '%s\\n' 'The file or folder could not be renamed. The destination may already exist.'; return 1",
    "  fi",
    "}",
  ];
}

async function renameDirect(context: RomFileContext, destination: string, caseOnly: boolean, sdk: number): Promise<void> {
  const slash = context.path.lastIndexOf("/");
  const parent = context.path.slice(0, slash);
  const originalName = context.path.slice(slash + 1);
  const args = [parent, originalName, destination.slice(slash + 1)];
  if (caseOnly) {
    const extension = context.directory ? "" : /\.[^.]+$/.exec(originalName)?.[0] ?? "";
    args.push(`emukase-rename-${crypto.randomUUID()}${extension}`);
  }
  await runFileScript(context, [
    `source="$1/$2"`,
    `destination="$1/$3"`,
    ...directFileGuard(context.directory),
    ...moveFile(sdk, context.directory),
    ...(caseOnly ? [
      `temporary="$1/$4"`,
      `move_rom "$source" "$temporary" || exit 1`,
      `if ! move_rom "$temporary" "$destination"; then`,
      `  if [ ${context.directory ? "-d" : "-f"} "$temporary" ] && ! [ -L "$temporary" ] && ! move_rom "$temporary" "$source"; then`,
      "    printf '%s\\n' 'The rename stopped and the original file name could not be restored. Refresh the library before trying again.'",
      "  fi",
      "  exit 1",
      "fi",
    ] : [`move_rom "$source" "$destination" || exit 1`]),
  ], args);
  // Older storage drivers do not update MediaStore on filesystem renames.
  // Keep the encoded scan paths out of the size-limited rename command.
  if (sdk < 30) {
    const broadcast = shellCommand("am", "broadcast", "--user", String(context.user), "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d");
    for (const path of [context.path, destination]) {
      try {
        const uri = `file://${path.split("/").map(encodeURIComponent).join("/")}`;
        await context.device.shell(`${broadcast} ${shellLiteral(uri)}`);
      } catch {
        // Scanner availability must not undo a successful rename.
      }
    }
  }
}

/** Rename the file in its existing directory; an existing destination is never replaced. */
export async function renamePlatformRom(
  device: DeviceTransport, platformId: string, relativePath: string, name: string, options: RomFileOptions = {},
): Promise<string> {
  const context = await romFileContext(device, platformId, relativePath, options);
  await renameFile(context, name);
  return `${relativePath.slice(0, relativePath.lastIndexOf("/") + 1)}${name}`;
}

export async function renameDeviceFile(device: DeviceTransport, path: string, name: string, signal?: AbortSignal): Promise<string> {
  await renameFile(await deviceFileContext(device, path, signal), name);
  return `${path.slice(0, path.lastIndexOf("/") + 1)}${name}`;
}

export async function renameDeviceDirectory(device: DeviceTransport, path: string, name: string, signal?: AbortSignal): Promise<string> {
  await renameFile(await deviceFileContext(device, path, signal, true), name);
  return `${path.slice(0, path.lastIndexOf("/") + 1)}${name}`;
}

async function renameFile(context: RomFileContext, name: string): Promise<void> {
  validateRomFilename(name);
  const slash = context.path.lastIndexOf("/");
  const parent = context.path.slice(0, slash);
  const destination = `${parent}/${name}`;
  if (destination === context.path) return;
  const sdk = await readAndroidSdk(context.device, context.signal);
  const caseOnly = destination.toLowerCase() === context.path.toLowerCase();
  const indexed = !context.deviceFile || (
    !context.directory && deviceFileCanUseMediaStoreRename(context.path, context.user) && !name.startsWith(".")
    && await hasContentCommand(context.device, context.user, context.signal)
  );
  const record = indexed ? await readRomRecord(context, `_data=${mediaStorePathLiteral(context.path)}`) : undefined;
  const collision = indexed ? await readRomRecord(context, `_data=${mediaStorePathLiteral(destination)} COLLATE NOCASE`) : undefined;
  if (collision && collision.id !== record?.id) throw new Error("A file with this name already exists. Choose another name.");
  // The filesystem can contain a destination that has not been indexed yet.
  if (!collision || sdk < 30) await runFileScript(context, [
    `destination="$1/$3"`,
    `if [ -e "$destination" ] || [ -L "$destination" ]; then`,
    ...(caseOnly ? [`if ! [ "$1/$2" -ef "$destination" ]; then`] : []),
    "printf '%s\\n' 'A file with this name already exists. Choose another name.'; exit 1",
    ...(caseOnly ? ["fi"] : []),
    "fi",
  ], [parent, context.path.slice(slash + 1), name]);
  // Android 10 skips physical publication renames for shell callers; older
  // providers also lack is_pending. Use the filesystem on those releases.
  if (record && sdk >= 30) {
    const originalName = context.path.slice(slash + 1);
    const dot = originalName.lastIndexOf(".");
    if (context.deviceFile && dot > 0 && !name.endsWith(originalName.slice(dot))) {
      throw new Error("Android’s file index requires keeping the original file extension.");
    }
    if (caseOnly) await renameCaseOnly(context, record, name);
    else await renameRecord(context, record, name);
  } else {
    await renameDirect(context, destination, caseOnly, sdk);
  }
}

/** Delete one ROM file, using MediaStore when indexed so Android's listing stays current. */
export async function deletePlatformRom(
  device: DeviceTransport, platformId: string, relativePath: string, options: RomFileOptions = {},
): Promise<void> {
  const context = await romFileContext(device, platformId, relativePath, options);
  await deleteFile(context);
}

export async function deleteDeviceFile(device: DeviceTransport, path: string, signal?: AbortSignal): Promise<void> {
  await deleteFile(await deviceFileContext(device, path, signal));
}

export async function deleteDeviceDirectory(device: DeviceTransport, path: string, signal?: AbortSignal): Promise<void> {
  await deleteFile(await deviceFileContext(device, path, signal, true));
}

async function deleteFile(context: RomFileContext): Promise<void> {
  const indexed = !context.deviceFile || (
    !context.directory && context.path.startsWith(`${primaryStorageForUser(context.user)}/`)
    && await hasContentCommand(context.device, context.user, context.signal)
  );
  const record = indexed ? await readRomRecord(context, `_data=${mediaStorePathLiteral(context.path)}`) : undefined;
  if (record) {
    await contentCommand(context.device, context.user, [
      "delete", "--where", `_data=${mediaStorePathLiteral(context.path)}`,
    ], context.signal, `${FILES_URI}/${record.id}`);
    if (await readRomRecord(context, `_id=${record.id}`)) throw new Error("Android could not delete this ROM file.");
  } else {
    await runFileScript(context, [
      `source="$1"`,
      ...directFileGuard(context.directory),
      `${shellCommand("rm", ...(context.directory ? ["-r"] : []))} "$source" 2>&1 || exit 1`,
    ], [context.path]);
  }
}
