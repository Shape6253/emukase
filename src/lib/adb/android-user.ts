import { shellCommand, shellLiteral, type DeviceTransport } from "./transport";
import { checkAbort } from "./setup-events";

const scopedDevices = new WeakMap<DeviceTransport, { device: DeviceTransport; user: number; signal?: AbortSignal }>();

export class AndroidUserChangedError extends Error {
  constructor() {
    super("Android user changed during setup. Reconnect to the selected profile.");
  }
}

export function primaryStorageForUser(user: number): string {
  if (!Number.isSafeInteger(user) || user < 0) throw new Error("Invalid Android user ID.");
  return `/storage/emulated/${user}`;
}

/** ADB paths must name the pinned profile explicitly. App-process aliases
 * such as /sdcard and /data/data are not safe in the shell's namespace. */
export function assertAndroidUserPaths(value: string, user: number): void {
  primaryStorageForUser(user);
  for (const match of value.matchAll(/\/(?:storage\/emulated|data\/user(?:_de)?)\/(\d+)(?=\/|[^\w]|$)/g)) {
    if (Number(match[1]) !== user) throw new Error("Path targets another Android user's storage.");
  }
  if (user !== 0 && /\/(?:sdcard|storage\/self\/primary|data\/data)(?=\/|[^\w]|$)/.test(value)) {
    throw new Error("Path uses an ambiguous Android profile alias.");
  }
}

function assertAndroidPathRoot(path: string, user: number): void {
  const root = path.replace(/\/{2,}/g, "/");
  const profile = /^\/(?:storage\/emulated|data\/user(?:_de)?)\/(\d+)(?=\/|$)/.exec(root)?.[1];
  if (profile !== undefined && Number(profile) !== user) throw new Error("Path targets another Android user's storage.");
  if (user !== 0 && /^\/(?:sdcard|storage\/self\/primary|data\/data)(?=\/|$)/.test(root)) {
    throw new Error("Path uses an ambiguous Android profile alias.");
  }
}

export async function readAndroidUser(device: DeviceTransport, signal?: AbortSignal): Promise<number> {
  const binding = scopedDevices.get(device);
  checkAbort(signal);
  checkAbort(binding?.signal);
  // A current-user query is already the check; do not route it through the
  // scoped shell guard and issue a second query. Only unwrap our own wrapper.
  const transport = binding?.device ?? device;
  const output = (await transport.shell(shellCommand("am", "get-current-user"))).trim();
  checkAbort(signal);
  checkAbort(binding?.signal);
  if (!/^(?:0|[1-9]\d*)$/.test(output) || !Number.isSafeInteger(Number(output))) {
    throw new Error("Android current user was not confirmed.");
  }
  const user = Number(output);
  if (device.androidUser !== undefined && device.androidUser !== user) {
    throw new AndroidUserChangedError();
  }
  return user;
}

export async function assertAndroidUser(device: DeviceTransport, user: number, signal?: AbortSignal): Promise<void> {
  primaryStorageForUser(user);
  if ((await readAndroidUser(device, signal)) !== user) {
    throw new AndroidUserChangedError();
  }
}

/** Our scoped shell already guards this exact user immediately before dispatch.
 * An androidUser property alone is not evidence that a transport is guarded. */
export async function androidUserShell(device: DeviceTransport, user: number, command: string, signal?: AbortSignal): Promise<string> {
  checkAbort(signal);
  const binding = scopedDevices.get(device);
  if (!binding || binding.user !== user) await assertAndroidUser(device, user, signal);
  const output = await device.shell(command);
  checkAbort(signal);
  return output;
}

function assertShellUser(command: string, user: number): void {
  // Unwrap shellCommand's nested single-quote escaping before inspecting arguments.
  const argumentsText = command.replaceAll("'\"'\"'", "'");
  assertAndroidUserPaths(argumentsText, user);
  for (const match of argumentsText.matchAll(/--user['"]*(?:\s+|=)['"]*([^\s'";]+)/g)) {
    if (match[1] !== String(user)) throw new Error("Shell operation targets another Android user.");
  }
}

async function scopedShell(device: DeviceTransport, user: number, signal: AbortSignal | undefined, command: string, args = ""): Promise<string> {
  assertShellUser(command, user);
  await assertAndroidUser(device, user, signal);
  const output = await device.shell(command + args);
  checkAbort(signal);
  return output;
}

/** Append validated absolute paths or single filename components to a scoped command. */
export async function androidUserShellWithPaths(device: DeviceTransport, command: string, ...paths: string[]): Promise<string> {
  const binding = scopedDevices.get(device);
  if (!binding) throw new Error("Android shell requires a selected profile.");
  for (const path of paths) {
    if (!path || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")
      || !path.startsWith("/") && path.includes("/")) {
      throw new Error("Unsafe Android shell path.");
    }
    assertAndroidPathRoot(path, binding.user);
  }
  const args = paths.map((path) => ` ${shellLiteral(path)}`).join("");
  return scopedShell(binding.device, binding.user, binding.signal, command, args);
}

/** Check the active user in the same shell as the given commands. The script
 * can include $emukase_android_user in its output for a before/after check. */
export async function runAndroidUserShellScript(
  device: DeviceTransport, user: number, script: readonly string[], signal?: AbortSignal,
): Promise<string> {
  primaryStorageForUser(user);
  const binding = scopedDevices.get(device);
  if (device.androidUser !== undefined && device.androidUser !== user) {
    throw new Error("Device is already bound to another Android user.");
  }
  checkAbort(binding?.signal);
  checkAbort(signal);
  const reportMismatch = shellCommand("printf", "%s\\n", "Android user changed during setup. Reconnect to the selected profile.");
  const command = shellCommand("sh", "-c", [
    "set -eu",
    `emukase_android_user=$(${shellCommand("am", "get-current-user")})`,
    `test "$emukase_android_user" = ${shellCommand(String(user))} || { ${reportMismatch} >&2; exit 1; }`,
    ...script,
  ].join("\n"));
  assertShellUser(command, user);
  const output = await (binding?.device ?? device).shell(command);
  checkAbort(binding?.signal);
  checkAbort(signal);
  return output;
}

/** Match process ownership too: the same package can run in several profiles. */
export async function androidUserProcessPid(
  device: DeviceTransport,
  packageName: string,
  user: number,
  signal?: AbortSignal,
): Promise<string> {
  await assertAndroidUser(device, user, signal);
  // Android 6/7 toolbox does not support -A or -o.
  const output = await device.shell(shellCommand("ps"));
  await assertAndroidUser(device, user, signal);
  return androidUserProcessPidFromOutput(output, packageName, user);
}

export function androidUserProcessPidFromOutput(output: string, packageName: string, user: number): string {
  primaryStorageForUser(user);
  const lines = output.trim().split(/\r?\n/);
  const header = lines.shift()?.trim().split(/\s+/) ?? [];
  if (output.length > 2_097_152 || !["USER", "UID"].includes(header[0] ?? "") || header[1] !== "PID" || header.at(-1) !== "NAME") {
    throw new Error("Android process ownership was not confirmed.");
  }
  const pids: string[] = [];
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    if (fields.at(-1) !== packageName) continue;
    const owner = fields[0] ?? "";
    const symbolic = /^u(0|[1-9]\d*)_([ai])(0|[1-9]\d*)$/.exec(owner);
    const uid = /^(?:0|[1-9]\d*)$/.test(owner) ? Number(owner)
      : symbolic ? Number(symbolic[1]) * 100000 + (symbolic[2] === "a" ? 10000 : 99000) + Number(symbolic[3])
      : NaN;
    const pid = fields[1] ?? "";
    if (!Number.isSafeInteger(uid) || uid < 0 || uid > 4_294_967_295
      || (symbolic && Number(symbolic[3]) >= (symbolic[2] === "a" ? 90000 : 1000))
      || !/^[1-9]\d*$/.test(pid) || !Number.isSafeInteger(Number(pid))) {
      throw new Error("Android process ownership was not confirmed.");
    }
    if (Math.floor(uid / 100000) === user) pids.push(pid);
  }
  if (pids.length > 1) throw new Error("Android app process identity is ambiguous.");
  return pids[0] ?? "";
}

/** Bind one run to the foreground user and recheck immediately before every
 * transport operation. Storage paths and explicit user arguments stay pinned. */
export function userScopedDevice(device: DeviceTransport, user: number, signal?: AbortSignal): DeviceTransport {
  primaryStorageForUser(user);
  const existing = scopedDevices.get(device);
  if (existing) {
    if (existing.user !== user) throw new Error("Device is already bound to another Android user.");
    if (!signal) return device;
  }
  if (device.androidUser !== undefined && device.androidUser !== user) {
    throw new Error("Device is already bound to another Android user.");
  }
  const transport = existing?.device ?? device;
  const scopedSignal = existing?.signal && signal ? AbortSignal.any([existing.signal, signal]) : signal;
  const scoped: DeviceTransport = {
    androidUser: user,
    restorationDevice: device.restorationDevice ?? device,
    shell(command) {
      return scopedShell(transport, user, scopedSignal, command);
    },
    async push(data, path, options) {
      if (path.split("/").some((part) => part === "." || part === "..") || path.includes("\0"))
        throw new Error("Unsafe Android file transfer path.");
      assertAndroidPathRoot(path, user);
      const signal = scopedSignal && options?.signal ? AbortSignal.any([scopedSignal, options.signal]) : scopedSignal ?? options?.signal;
      await assertAndroidUser(transport, user, signal);
      await transport.push(data, path, { ...options, signal });
      await assertAndroidUser(transport, user, signal);
    },
    async install(apk, expectedUser = user, installerPackageName, options) {
      if (expectedUser !== user) throw new Error("APK installation targets another Android user.");
      const signal = scopedSignal && options?.signal ? AbortSignal.any([scopedSignal, options.signal]) : scopedSignal ?? options?.signal;
      await assertAndroidUser(transport, user, signal);
      await transport.install(apk, user, installerPackageName, signal ? { ...options, signal } : options);
      await assertAndroidUser(transport, user, signal);
    },
    async writeContent(data, uri, expectedUser, options) {
      if (expectedUser !== user) throw new Error("Content transfer targets another Android user.");
      const signal = scopedSignal && options?.signal ? AbortSignal.any([scopedSignal, options.signal]) : scopedSignal ?? options?.signal;
      await assertAndroidUser(transport, user, signal);
      await transport.writeContent(data, uri, user, { ...options, signal });
      await assertAndroidUser(transport, user, signal);
    },
  };
  scopedDevices.set(scoped, { device: transport, user, signal: scopedSignal });
  return scoped;
}
