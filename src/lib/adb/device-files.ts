import { AndroidUserChangedError, androidUserShellWithPaths, primaryStorageForUser, readAndroidUser, userScopedDevice } from "./android-user";
import { cleanQueryOutput, contentCommand, mediaStorePathLiteral } from "./media-store";
import { shellCommand, type DeviceTransport } from "./transport";
import { validateDirectoryPath } from "./device-storage";

export interface DeviceFileEntry {
  name: string;
  directory: boolean;
  bytes?: number;
}

export interface DeviceDirectory {
  androidUser: number;
  path: string;
  entries: DeviceFileEntry[];
  fromIndex: boolean;
  directWritable: boolean;
}

function sortEntries(entries: DeviceFileEntry[]): DeviceFileEntry[] {
  return entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

/** List just one level; fall back to the same MediaStore used by the ROM library. */
export async function listDeviceDirectory(device: DeviceTransport, requested?: string, signal?: AbortSignal): Promise<DeviceDirectory> {
  const user = await readAndroidUser(device, signal);
  const root = primaryStorageForUser(user);
  let path = requested ?? root;
  validateDirectoryPath(path);
  const scoped = userScopedDevice(device, user, signal);
  try {
    const resolved = (await androidUserShellWithPaths(scoped, "readlink -f", path)).replace(/\r?\n$/, "");
    validateDirectoryPath(resolved);
    path = resolved;
  } catch (error) {
    // Hidden profile storage may still be readable through MediaStore.
    signal?.throwIfAborted();
    if (error instanceof AndroidUserChangedError) throw error;
  }
  const prefix = path === "/" ? "/" : `${path}/`;
  let directWritable = false;
  async function readDirectFields(withSizes: boolean): Promise<string[]> {
    // Older Toybox versions can batch-print paths but lack find -printf.
    const action = (kind: string): string => withSizes
      ? `-printf "${kind}\\0%s\\0%p\\0"`
      : `-exec printf "${kind}\\0\\0%s\\0" {} +`;
    const script = [
      'test -d "$1" && test -x "$1" || exit 1',
      'if test -w "$1"; then printf "writable\\0"; else printf "read-only\\0"; fi',
      'test -r "$1" && find "$1" -mindepth 1 -maxdepth 1 \\',
      `  -type d ${action("directory")} -o -type f ${action("regular file")} 2>/dev/null || printf "find-error\\0"`,
    ].join("\n");
    const output = await androidUserShellWithPaths(scoped, shellCommand("sh", "-c", script, "sh"), path);
    const fields = output.split("\0");
    if (fields.pop() !== "") throw new Error("Incomplete Android folder listing.");
    const access = fields.shift();
    if (access !== "writable" && access !== "read-only") throw new Error("Invalid Android folder listing.");
    directWritable = access === "writable";
    return fields;
  }
  try {
    let fields = await readDirectFields(true);
    if (fields.length === 1 && fields[0] === "find-error") fields = await readDirectFields(false);
    const findError = fields.at(-1) === "find-error";
    if (findError) fields.pop();
    if (fields.length % 3 !== 0) throw new Error("Incomplete Android folder listing.");
    const entries: DeviceFileEntry[] = [];
    for (let index = 0; index < fields.length; index += 3) {
      const kind = fields[index];
      const rawBytes = fields[index + 1];
      const fullPath = fields[index + 2];
      if (!fullPath?.startsWith(prefix)) throw new Error("Invalid Android folder listing.");
      const name = fullPath.slice(prefix.length);
      if (!name || name.includes("/")) throw new Error("Unexpected Android file path.");
      if (kind === "directory" || kind === "regular file") {
        const bytes = rawBytes && /^\d+$/.test(rawBytes) ? Number(rawBytes) : undefined;
        entries.push({ name, directory: kind === "directory", bytes: Number.isSafeInteger(bytes) ? bytes : undefined });
      }
    }
    if (findError && !entries.length) throw new Error("Android could not list this folder.");
    return { androidUser: user, path, entries: sortEntries(entries), fromIndex: false, directWritable };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AndroidUserChangedError || (path !== root && !path.startsWith(`${root}/`))) throw error;
    const glob = prefix.replace(/[\[\]*?]/g, (character) => `[${character}]`);
    const output = cleanQueryOutput(await contentCommand(scoped, user, [
      "query", "--projection", "_id:_data:format:_size", "--where",
      `_data GLOB ${mediaStorePathLiteral(`${glob}*`)} AND NOT (_data GLOB ${mediaStorePathLiteral(`${glob}*/*`)})`,
    ], signal));
    if (output === "No result found.") {
      const folder = cleanQueryOutput(await contentCommand(scoped, user, [
        "query", "--projection", "_id", "--where", `_data=${mediaStorePathLiteral(path)} AND format=12289`,
      ], signal));
      if (folder === "No result found.") throw error;
      if (!/^Row: 0 _id=[1-9]\d{0,18}$/.test(folder)) throw new Error("Android could not confirm this folder through MediaStore.");
      return { androidUser: user, path, entries: [], fromIndex: true, directWritable };
    }
    const entries: DeviceFileEntry[] = [];
    for (const line of output.split(/\r?\n/)) {
      const match = /^Row: \d+ _id=\d+, _data=(.+), format=(\d+|null|NULL), _size=(\d+|null|NULL)$/.exec(line);
      const fullPath = match?.[1];
      const directory = match?.[2] === "12289";
      const rawBytes = match?.[3];
      const bytes = rawBytes && /^\d+$/.test(rawBytes) ? Number(rawBytes) : undefined;
      if (!fullPath?.startsWith(prefix) || bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) throw new Error("Android could not list this folder through MediaStore.");
      const name = fullPath.slice(prefix.length);
      if (!name || name.includes("/") || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Unexpected indexed file path.");
      entries.push({ name, directory, bytes });
    }
    return { androidUser: user, path, entries: sortEntries(entries), fromIndex: true, directWritable };
  }
}
