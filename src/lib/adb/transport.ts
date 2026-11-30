export type FileData = Uint8Array | Blob;
export type Apk = FileData;

export interface FileTransferOptions {
  signal?: AbortSignal;
  onProgress?: (transferredBytes: number) => void;
}

export interface ApkInstallOptions {
  grantRuntimePermissions?: boolean;
  signal?: AbortSignal;
  /** Called when Android confirms installation, before post-install profile checks. */
  onInstalled?: () => void;
}

/** No Bun or filesystem dependencies: the installer can also use a WebADB adapter. */
export interface DeviceTransport {
  /** Foreground Android user pinned for this operation, when scoped. */
  readonly androidUser?: number;
  /** Original connection for cleanup and restoration after cancellation. */
  readonly restorationDevice?: DeviceTransport;
  shell(command: string): Promise<string>;
  push(data: FileData, remotePath: string, options?: FileTransferOptions): Promise<void>;
  writeContent(data: FileData, uri: string, user: number, options?: FileTransferOptions): Promise<void>;
  install(apk: Apk, user?: number, installerPackageName?: string, options?: ApkInstallOptions): Promise<void>;
}

export function shellCommand(...args: string[]): string {
  return args.map((arg) => `'${arg.replaceAll("'", "'\"'\"'")}'`).join(" ");
}

/** Encode literal data so option-like text stays distinct from profile flags. */
export function shellLiteral(value: string): string {
  const singleQuoted = shellCommand(value).replace(/-(?=-)/g, "-''");
  if (!value.includes("'")) return singleQuoted;
  // Apostrophes can otherwise inflate long paths past the ADB service limit.
  const doubleQuoted = `"${value.replace(/[\\$`"]/g, "\\$&").replace(/-(?=-)/g, '-""')}"`;
  return singleQuoted.length <= doubleQuoted.length ? singleQuoted : doubleQuoted;
}

export function checkActivityStart(output: string): void {
  // `am start` can report an error while returning exit code 0.
  if (/Error:|Exception|Permission Denial|Status:\s*(?!ok\b)\S+/i.test(output)) {
    throw new Error(`Android failed to launch the application:\n${output.trim()}`);
  }
}
