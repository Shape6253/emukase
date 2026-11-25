import { androidUserShellWithPaths, assertAndroidUser, primaryStorageForUser, readAndroidUser, userScopedDevice } from "./android-user";
import { libraryPlatform } from "./library-catalog";
import { librarySystem } from "./library-systems";
import { validateLibrarySupportSelection } from "./library-support-inputs";
import { shellCommand, type DeviceTransport } from "./transport";
import { readAndroidSdk } from "./android-version";
import { workspacePaths, type LibraryFolderOptions } from "./workspace";
import { cleanQueryOutput, contentCommand, hasContentCommand, mediaStorePathLiteral, queryMediaStoreFiles } from "./media-store";
import { recoverMediaStoreUploads, uploadMediaStoreFile } from "./media-store-upload";
import { isSharedStorageChild, validateDirectoryPath } from "./device-storage";

export interface LibraryUploadProgress {
  filename: string;
  fileIndex: number;
  fileCount: number;
  transferredBytes: number;
  totalBytes: number;
}

export type RomUploadProgress = LibraryUploadProgress;

export interface LibraryUploadOptions {
  folders?: LibraryFolderOptions;
  signal?: AbortSignal;
  onProgress?: (progress: LibraryUploadProgress) => void;
}

export type RomUploadOptions = LibraryUploadOptions;

export interface LibraryUploadResult {
  uploaded: number;
  skipped: number;
}

export type RomUploadResult = LibraryUploadResult;

type PreparedUploadOptions = Pick<LibraryUploadOptions, "signal" | "onProgress">;

export interface PreparedRomUpload {
  readonly androidUser: number;
  upload(file: File, options?: PreparedUploadOptions): Promise<RomUploadResult>;
}

interface LibraryUploadContext {
  device: DeviceTransport;
  user: number;
  directory: string;
  existingNames: Set<string>;
  checkIndexedDestination?: boolean;
}

function validUploadFilename(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".."
    && !/[\u0000-\u001f\u007f/\\"*:<>?|]/.test(name) && new TextEncoder().encode(name).length <= 255;
}

function validateFiles(files: readonly File[], allowEmpty = false): number {
  if (!files.length) throw new Error("Choose at least one file.");
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (!(file instanceof File) || !validUploadFilename(file.name)) {
      throw new Error("File names must be valid Android file names, without paths or control characters.");
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0 || (!allowEmpty && file.size === 0)) throw new Error(`The file ${file.name} is empty or has an invalid size.`);
    const name = file.name.toLowerCase();
    if (names.has(name)) throw new Error(`More than one selected file is named ${file.name}. Upload them separately.`);
    names.add(name);
    total += file.size;
    if (!Number.isSafeInteger(total)) throw new Error("The selected files are too large to track their size accurately.");
  }
  return total;
}

async function destinationExists(device: DeviceTransport, path: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const marker = `__emukase_rom_exists_${crypto.randomUUID()}__`;
  // An ADB-copied file can exist before MediaStore indexes it. A failed test
  // can also mean storage is hidden from shell, so keep the index fallback.
  const script = [
    'if [ -e "$1" ] || [ -L "$1" ]; then',
    '  printf "%s:yes\\n" "$2"',
    "else",
    '  printf "%s:unknown\\n" "$2"',
    "fi",
  ];
  const output = (await runUploadScript(device, script, path, marker)).trim();
  signal?.throwIfAborted();
  if (output === `${marker}:yes`) return true;
  if (output === `${marker}:unknown`) return false;
  throw new Error("Android did not confirm the upload destination check.");
}

async function indexedDestinationExists(device: DeviceTransport, user: number, path: string, signal?: AbortSignal): Promise<boolean> {
  const output = cleanQueryOutput(await contentCommand(device, user, [
    "query", "--projection", "_id", "--where", `_data=${mediaStorePathLiteral(path)} COLLATE NOCASE`,
  ], signal));
  if (output === "No result found.") return false;
  if (!output.split(/\r?\n/).every((line) => /^Row: \d+ _id=[1-9]\d{0,18}$/.test(line))) {
    throw new Error("Android did not confirm the upload destination check.");
  }
  return true;
}

async function preparePlatformUpload(
  device: DeviceTransport, platformId: string, target: "roms" | "bios", options: LibraryUploadOptions,
): Promise<LibraryUploadContext> {
  const platform = target === "roms" ? librarySystem(platformId) : libraryPlatform(platformId);
  const user = await readAndroidUser(device, options.signal);
  const scoped = userScopedDevice(device, user, options.signal);
  const sdk = await readAndroidSdk(scoped, options.signal);
  // API 29 skips shell callers' publication rename and size refresh.
  if (sdk < 30) throw new Error("File uploads through MediaStore require Android 11 or newer.");
  const workspace = workspacePaths(primaryStorageForUser(user), options.folders);
  const directory = target === "bios" && platform.cores.length ? workspace.bios : `${workspace[target]}/${platform.id}`;
  await recoverMediaStoreUploads(scoped, user, directory, options.signal);
  const existingFiles = await queryMediaStoreFiles(scoped, user, directory, options.signal);
  const existingNames = new Set(existingFiles.map((entry) => entry.path.toLowerCase()));
  return { device: scoped, user, directory, existingNames };
}

/** File slices flow directly to ADB; file size never determines browser memory use. */
async function uploadPreparedFiles(
  context: LibraryUploadContext, files: readonly File[], totalBytes: number, options: PreparedUploadOptions,
): Promise<LibraryUploadResult> {
  const { user, directory, existingNames } = context;
  // Bind cancellation to this transfer without aborting the reusable queue context.
  const scoped = userScopedDevice(context.device, user, options.signal);
  const result: LibraryUploadResult = { uploaded: 0, skipped: 0 };
  let completedBytes = 0;
  for (const [index, file] of files.entries()) {
    options.signal?.throwIfAborted();
    const destination = `${directory}/${file.name}`;
    const progress = (bytes: number): void => options.onProgress?.({
      filename: file.name, fileIndex: index + 1, fileCount: files.length,
      transferredBytes: completedBytes + bytes, totalBytes,
    });
    progress(0);
    if (existingNames.has(destination.toLowerCase()) || await destinationExists(scoped, destination, options.signal)
      || context.checkIndexedDestination && await indexedDestinationExists(scoped, user, destination, options.signal)) {
      result.skipped++;
    } else {
      await uploadMediaStoreFile(scoped, user, directory, file, { signal: options.signal, onProgress: progress });
      result.uploaded++;
    }
    existingNames.add(destination.toLowerCase());
    completedBytes += file.size;
    progress(0);
  }
  await assertAndroidUser(scoped, user, options.signal);
  return result;
}

async function uploadPlatformFiles(
  device: DeviceTransport, platformId: string, files: readonly File[], target: "roms" | "bios", options: LibraryUploadOptions,
): Promise<LibraryUploadResult> {
  const totalBytes = validateFiles(files);
  const context = await preparePlatformUpload(device, platformId, target, options);
  return uploadPreparedFiles(context, files, totalBytes, options);
}

/** Prepare once for a queue; each file may be canceled independently. */
export async function preparePlatformRomUpload(
  device: DeviceTransport, platformId: string, options: Pick<RomUploadOptions, "folders" | "signal"> = {},
): Promise<PreparedRomUpload> {
  const context = await preparePlatformUpload(device, platformId, "roms", options);
  return {
    androidUser: context.user,
    upload(file, transferOptions = {}) {
      const totalBytes = validateFiles([file]);
      return uploadPreparedFiles(context, [file], totalBytes, transferOptions);
    },
  };
}

/** Prefer direct storage access and reuse the ROM pipeline for hidden profile folders. */
export async function prepareDirectoryUpload(
  device: DeviceTransport, directory: string, signal?: AbortSignal,
): Promise<PreparedRomUpload> {
  validateDirectoryPath(directory);
  const user = await readAndroidUser(device, signal);
  const root = primaryStorageForUser(user);
  if (directory !== root && !isSharedStorageChild(directory, root)
    && !/^\/storage\/(?!emulated$|self$)[A-Za-z0-9-]+$/.test(directory)) {
    throw new Error("Choose a folder in the selected Android profile or removable storage.");
  }
  const scoped = userScopedDevice(device, user, signal);
  const sdk = await readAndroidSdk(scoped, signal);
  const direct = (await runUploadScript(scoped, [
    CANONICAL_PATH_FUNCTION,
    "directory=$1",
    `if ${DIRECTORY_CHECK}; then printf 'yes'; else printf 'no'; fi`,
  ], directory)) === "yes";
  let context: LibraryUploadContext | undefined;
  if (direct) {
    await recoverDirectUploads(scoped, directory, signal).catch(() => signal?.throwIfAborted());
  } else {
    const relative = directory.slice(root.length + 1);
    if (!directory.startsWith(`${root}/`) || sdk < 30
      || /^Android\/(?:data|obb)(?:\/|$)/i.test(relative)
      || directory.split("/").some((part) => part.startsWith("."))
      || !await hasContentCommand(scoped, user, signal)) {
      throw new Error("Android does not allow uploads to this folder.");
    }
    await recoverMediaStoreUploads(scoped, user, directory, signal);
    context = { device: scoped, user, directory, existingNames: new Set(), checkIndexedDestination: true };
  }
  return {
    androidUser: user,
    upload(file, options = {}) {
      const totalBytes = validateFiles([file], true);
      if (!context) return uploadDirectoryFile(scoped, user, directory, sdk, file, options);
      if (file.name.startsWith(".")) throw new Error("Android requires direct folder access to upload hidden files.");
      return uploadPreparedFiles(context, [file], totalBytes, options);
    },
  };
}

function runUploadScript(device: DeviceTransport, script: readonly string[], ...args: string[]): Promise<string> {
  return androidUserShellWithPaths(device, shellCommand("sh", "-c", script.join("\n"), "sh"), ...args);
}

const CANONICAL_PATH_FUNCTION = 'is_canonical() { [ "$(readlink -f "$1")" = "$1" ]; }';
const DIRECTORY_CHECK = '[ -d "$directory" ] && [ -w "$directory" ] && [ -x "$directory" ] && is_canonical "$directory"';
const DIRECT_STAGE_NAME = /^\.emukase-upload-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DIRECT_STAGE_OWNER = "emukase-direct-upload-v1:";

// The marker distinguishes staged uploads from other files in shared storage.
// Bound the read to one valid filename (255 UTF-8 bytes) plus the marker and one extra byte.
const READ_STAGE_OWNER = `[ -f "$stage/owner" ] && [ ! -L "$stage/owner" ] && dd if="$stage/owner" bs=${DIRECT_STAGE_OWNER.length + 256} count=1 2>/dev/null`;

async function recoverDirectUploads(device: DeviceTransport, directory: string, signal?: AbortSignal): Promise<void> {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return;
  const output = await runUploadScript(device, [
    CANONICAL_PATH_FUNCTION,
    'is_canonical "$1" || exit 1',
    'for stage in "$1"/.emukase-upload-*; do',
    '  [ -d "$stage" ] && [ ! -L "$stage" ] || continue',
    '  printf "%s\\n" "${stage##*/}"',
    "done",
  ], directory);
  for (const name of output.split("\n")) {
    signal?.throwIfAborted();
    if (!DIRECT_STAGE_NAME.test(name)) continue;
    const stage = `${directory}/${name}`;
    await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      signal?.throwIfAborted();
      const owner = await runUploadScript(device, [
        CANONICAL_PATH_FUNCTION,
        "stage=$1",
        `if is_canonical "$stage"; then ${READ_STAGE_OWNER} || :; fi`,
      ], stage);
      if (!owner.startsWith(DIRECT_STAGE_OWNER)) return;
      const filename = owner.slice(DIRECT_STAGE_OWNER.length);
      if (validUploadFilename(filename)) await removeTemporaryUpload(device, stage, filename);
    }).catch(() => signal?.throwIfAborted());
  }
}

async function uploadDirectoryFile(
  device: DeviceTransport, user: number, directory: string, sdk: number, file: File, options: PreparedUploadOptions,
): Promise<RomUploadResult> {
  const target = `${directory}/${file.name}`;
  const transfer = userScopedDevice(device, user, options.signal);
  if (await destinationExists(transfer, target, options.signal)) return { uploaded: 0, skipped: 1 };
  const name = `.emukase-upload-${crypto.randomUUID()}`;
  const upload = (): Promise<RomUploadResult> =>
    writeDirectUpload(transfer, userScopedDevice(device.restorationDevice ?? device, user),
      directory, name, sdk, file, options);
  const locks = globalThis.navigator?.locks;
  return typeof locks?.request === "function" ? locks.request(name, { signal: options.signal }, upload) : upload();
}

async function writeDirectUpload(
  transfer: DeviceTransport, cleanup: DeviceTransport, directory: string, stageName: string, sdk: number,
  file: File, options: PreparedUploadOptions,
): Promise<RomUploadResult> {
  const stage = `${directory}/${stageName}`;
  const temporary = `${stage}/payload/${file.name}`;
  const targetExists = '[ -e "$target" ] || [ -L "$target" ]';
  let result: string;
  try {
    // The scoped shell can report cancellation after Android creates the stage.
    await runUploadScript(transfer, [
      CANONICAL_PATH_FUNCTION,
      "directory=$1",
      "stage=$directory/$2",
      `${DIRECTORY_CHECK} || exit 1`,
      "umask 077",
      'mkdir "$stage" || exit 1',
      `printf '%s%s' '${DIRECT_STAGE_OWNER}' "$3" > "$stage/owner" || exit 1`,
      'mkdir "$stage/payload"',
    ], directory, stageName, file.name);
    await transfer.push(file, temporary, { signal: options.signal, onProgress(bytes) {
      options.onProgress?.({ filename: file.name, fileIndex: 1, fileCount: 1, transferredBytes: bytes, totalBytes: file.size });
    } });
    // Legacy Toybox joins the source basename to the parent directory once.
    // Passing the file path as the destination could move into a newly created folder.
    const move = sdk >= 30 ? 'mv -nT "$staged" "$target"' : 'mv -n "$staged" "$directory/"';
    result = await runUploadScript(transfer, [
      CANONICAL_PATH_FUNCTION,
      "directory=$1",
      "target=$directory/$3",
      "staged=$directory/$2/payload/$3",
      `${DIRECTORY_CHECK} || exit 1`,
      'is_canonical "$staged" && [ -f "$staged" ] || exit 1',
      `if ${targetExists}; then printf 'exists'; exit 0; fi`,
      `${move} || { if [ -d "$target" ]; then printf 'exists'; exit 0; fi; exit 1; }`,
      'if [ -e "$staged" ] || [ -L "$staged" ]; then',
      `  ${targetExists} || exit 1; printf 'exists';`,
      'elif [ -f "$target" ] && [ ! -L "$target" ]; then printf "uploaded"; else exit 1; fi',
    ], directory, stageName, file.name);
    if (result !== "uploaded" && result !== "exists") throw new Error("Android did not confirm the file upload.");
  } catch (error) {
    try {
      await removeTemporaryUpload(cleanup, stage, file.name);
    } catch (cleanupError) {
      throw new Error("Android could not restore the folder after an interrupted upload.", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    throw error;
  }
  if (result === "uploaded") {
    await removeTemporaryUpload(cleanup, stage, file.name).catch(() => {});
    return { uploaded: 1, skipped: 0 };
  }
  await removeTemporaryUpload(cleanup, stage, file.name);
  return { uploaded: 0, skipped: 1 };
}

async function removeTemporaryUpload(device: DeviceTransport, stage: string, filename: string): Promise<void> {
  await runUploadScript(device, [
    CANONICAL_PATH_FUNCTION,
    "stage=$1",
    'is_canonical "$stage" || exit 0',
    `owner=$(${READ_STAGE_OWNER} && printf '.') || exit 0`,
    `[ "$owner" = "${DIRECT_STAGE_OWNER}$2." ] || exit 0`,
    "payload=$stage/payload",
    "staged=$payload/$2",
    'if is_canonical "$payload" && [ -d "$payload" ]; then',
    '  if [ -f "$staged" ] && [ ! -L "$staged" ]; then rm -f "$staged" || exit 1; fi',
    '  rmdir "$payload" 2>/dev/null || :',
    "fi",
    'rm -f "$stage/owner" || exit 1',
    'rmdir "$stage" 2>/dev/null || :',
  ], stage, filename);
}

/** Store support files in the shared library without opening an emulator. */
export async function uploadPlatformSupportFiles(
  device: DeviceTransport, platformId: string, requirementId: string, files: readonly File[], options: LibraryUploadOptions = {},
): Promise<LibraryUploadResult> {
  const platform = libraryPlatform(platformId);
  const requirement = platform.requirements.find((entry) => entry.id === requirementId);
  if (!requirement) throw new Error("The support requirement is unavailable for this platform.");
  validateLibrarySupportSelection(requirement, files);
  for (const file of files) {
    if (!(file instanceof File) || !requirement.matches(platform.cores.length ? file.name : `${platform.id}/${file.name}`)) {
      throw new Error(`Expected: ${requirement.expected}.`);
    }
  }
  return uploadPlatformFiles(device, platformId, files, "bios", options);
}

/** Store ROM files without opening an emulator or changing its configuration. */
export async function uploadPlatformRoms(
  device: DeviceTransport, platformId: string, files: readonly File[], options: RomUploadOptions = {},
): Promise<RomUploadResult> {
  return uploadPlatformFiles(device, platformId, files, "roms", options);
}
