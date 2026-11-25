<script lang="ts">
  import { onDestroy } from "svelte";
  import { prepareDirectoryUpload, preparePlatformRomUpload, type RomUploadProgress } from "./adb/library-upload";
  import { userScopedDevice } from "./adb/android-user";
  import type { LibraryFileEntry } from "./adb/library-scan";
  import type { DeviceState } from "./device-state.svelte";
  import type { LibrarySettings } from "./library-settings.svelte";

  let { device, settings, platformId, directory, androidUser, disabled, onFileUploaded, onComplete }: {
    device: DeviceState;
    settings: LibrarySettings;
    platformId?: string;
    directory: string;
    androidUser?: number;
    disabled: boolean;
    onFileUploaded?: (user: number, file: LibraryFileEntry) => void;
    onComplete: () => void;
  } = $props();

  let input: HTMLInputElement | undefined = $state();
  let cancellationDialog: HTMLDialogElement | undefined = $state();
  let uploading = $state(false);
  let canceling = $state(false);
  let pendingFiles = $state<{ id: string; file: File }[]>([]);
  let completedFiles = $state(0);
  let dragging = $state(false);
  let progress = $state<RomUploadProgress>();
  let message = $state("");
  let errorMessage = $state("");
  type ActiveTransfer = { file: File; controller: AbortController };
  let activeTransfer = $state<ActiveTransfer>();
  let cancelTarget = $state<ActiveTransfer>();
  const userCancellation = new Error("ROM upload canceled.");
  let controller: AbortController | undefined;
  let destroyed = false;
  const source = $derived(platformId === undefined
    ? JSON.stringify([directory, androidUser])
    : JSON.stringify([settings.libraryFolder, settings.romsFolder, settings.biosFolder, platformId]));
  const unavailable = $derived((disabled && !uploading) || !device.connected || device.pending !== undefined || canceling || (platformId !== undefined && settings.foldersInvalid));
  const fileLabel = $derived(platformId === undefined ? "files" : "ROM files");
  const queuedCount = $derived(pendingFiles.length);
  const percent = $derived(progress ? progress.totalBytes === 0 ? 100 : Math.min(100, Math.floor(progress.transferredBytes / progress.totalBytes * 100)) : 0);

  $effect(() => {
    const connection = device.connection;
    void connection;
    void source;
    message = "";
    errorMessage = "";
    return () => controller?.abort(new Error("The library source changed."));
  });

  async function upload(files: File[]): Promise<void> {
    if (unavailable || !files.length) return;
    const connection = device.connection;
    if (!connection) return;
    pendingFiles.push(...files.map((file) => ({ id: crypto.randomUUID(), file })));
    if (uploading) return;
    const uploadPlatformId = platformId;
    const uploadDirectory = directory;
    const uploadUser = androidUser;
    const folders = settings.folderOptions;
    const uploadSource = source;
    const isCurrentSource = (): boolean => !destroyed && device.connection === connection && source === uploadSource;
    const abort = new AbortController();
    controller = abort;
    const onAbort = (): void => {
      canceling = true;
      pendingFiles = [];
      closeCancellationDialog();
      activeTransfer?.controller.abort(abort.signal.reason);
    };
    abort.signal.addEventListener("abort", onAbort, { once: true });
    uploading = true;
    device.setupRunning = true;
    progress = undefined;
    completedFiles = 0;
    message = "";
    errorMessage = "";
    void connection.disconnected.then(() => abort.abort(new Error("The USB connection was disconnected.")));
    let uploaded = 0;
    let skipped = 0;
    let canceled = 0;
    try {
      if (uploadPlatformId === undefined && uploadUser === undefined) throw new Error("Android storage profile is unavailable.");
      const transport = uploadUser === undefined ? connection.transport : userScopedDevice(
        connection.transport, uploadUser, abort.signal,
      );
      const prepared = uploadPlatformId === undefined
        ? await prepareDirectoryUpload(transport, uploadDirectory, abort.signal)
        : await preparePlatformRomUpload(connection.transport, uploadPlatformId, {
          folders,
          signal: abort.signal,
        });
      while (pendingFiles.length) {
        abort.signal.throwIfAborted();
        const entry = pendingFiles.shift();
        if (!entry) break;
        progress = undefined;
        const transfer = { file: entry.file, controller: new AbortController() };
        activeTransfer = transfer;
        try {
          const result = await prepared.upload(entry.file, {
            signal: transfer.controller.signal,
            onProgress(value) { progress = value; },
          });
          abort.signal.throwIfAborted();
          uploaded += result.uploaded;
          skipped += result.skipped;
          if (result.uploaded && isCurrentSource()) {
            onFileUploaded?.(prepared.androidUser, { relativePath: entry.file.name, bytes: entry.file.size });
          }
        } catch (error) {
          if (abort.signal.aborted || transfer.controller.signal.reason !== userCancellation || !isUserCancellation(error)) throw error;
          canceled++;
        } finally {
          closeCancellationDialog();
          activeTransfer = undefined;
          if (!abort.signal.aborted) canceling = false;
        }
        completedFiles++;
      }
      message = `${uploaded} ${uploaded === 1 ? "file" : "files"} uploaded.${skipped ? ` ${skipped} existing ${skipped === 1 ? "file" : "files"} kept.` : ""}${canceled ? ` ${canceled} ${canceled === 1 ? "file" : "files"} canceled.` : ""}`;
    } catch (error) {
      message = "";
      if (abort.signal.reason === userCancellation && isUserCancellation(error)) {
        message = "Upload canceled. Completed files have been kept.";
      } else {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      abort.signal.removeEventListener("abort", onAbort);
      pendingFiles = [];
      controller = undefined;
      uploading = false;
      canceling = false;
      device.setupRunning = false;
      if (isCurrentSource()) onComplete();
    }
  }

  function isUserCancellation(error: unknown): boolean {
    if (error === userCancellation) return true;
    return error instanceof Error && error.cause instanceof Error &&
      !(error.cause instanceof AggregateError) && isUserCancellation(error.cause);
  }

  function closeCancellationDialog(): void {
    cancellationDialog?.close();
    cancelTarget = undefined;
  }

  function cancelUpload(scope: "current" | "queue"): void {
    if (!activeTransfer || canceling || (cancelTarget && cancelTarget !== activeTransfer)) return;
    closeCancellationDialog();
    canceling = true;
    if (scope === "queue") controller?.abort(userCancellation);
    else activeTransfer.controller.abort(userCancellation);
  }

  function requestCancellation(): void {
    if (canceling) return;
    if (!activeTransfer) {
      controller?.abort(userCancellation);
      return;
    }
    if (!queuedCount) {
      cancelUpload("current");
      return;
    }
    cancelTarget = activeTransfer;
    cancellationDialog?.showModal();
  }

  function removeQueuedFile(id: string): void {
    pendingFiles = pendingFiles.filter((entry) => entry.id !== id);
  }

  function drop(event: DragEvent): void {
    event.preventDefault();
    dragging = false;
    if (unavailable || !event.dataTransfer) return;
    if (Array.from(event.dataTransfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
      errorMessage = `Drop ${fileLabel}, rather than folders.`;
      return;
    }
    void upload(Array.from(event.dataTransfer.files));
  }

  onDestroy(() => {
    destroyed = true;
    controller?.abort(new Error("ROM upload canceled because the page closed."));
  });
</script>

<div class="mt-3">
  <input
    bind:this={input}
    id="library-rom-input"
    type="file"
    multiple
    disabled={unavailable}
    aria-label={`Choose ${fileLabel}`}
    class="sr-only"
    tabindex="-1"
    onchange={(event) => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      void upload(files);
    }}
  />
  <button
    id="library-rom-upload"
    type="button"
    aria-disabled={unavailable}
    onclick={() => { if (!unavailable) input?.click(); }}
    ondragover={(event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = unavailable ? "none" : "copy";
      dragging = !unavailable;
    }}
    ondragleave={() => { dragging = false; }}
    ondrop={drop}
    class="flex w-full flex-col items-center gap-1 rounded-ui border border-dashed px-4 py-5 text-center transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 {dragging ? 'border-zinc-500 bg-zinc-100 dark:border-zinc-400 dark:bg-zinc-900' : 'border-zinc-300 dark:border-zinc-700'} {unavailable ? 'cursor-not-allowed opacity-50' : 'hover:border-zinc-500 hover:bg-zinc-50 dark:hover:border-zinc-500 dark:hover:bg-zinc-900'}"
  >
    <span class="text-sm font-medium text-zinc-900 dark:text-zinc-50">{uploading ? `Drop more ${fileLabel} here or click to add to the queue` : `Drop ${fileLabel} here or click to choose`}</span>
    <span class="break-all text-xs text-zinc-500 dark:text-zinc-400">Upload to {directory}</span>
    <span class="text-xs text-zinc-500 dark:text-zinc-400">Existing files are kept.</span>
  </button>
  {#if uploading && progress}
    <div class="mt-3">
      <p class="break-all text-xs text-zinc-600 dark:text-zinc-400">{completedFiles + 1}/{completedFiles + 1 + queuedCount} · {progress.filename} · {percent}%</p>
      <progress aria-label="File upload progress" value={progress.totalBytes === 0 ? 1 : progress.transferredBytes} max={progress.totalBytes || 1} class="mt-1 h-1.5 w-full accent-zinc-700 dark:accent-zinc-300"></progress>
    </div>
  {/if}
  {#if queuedCount}
    <p role="status" class="mt-3 text-xs text-zinc-500 dark:text-zinc-400">{queuedCount} {queuedCount === 1 ? "file" : "files"} queued.</p>
    <ul aria-label="Queued ROM files" class="mt-1 max-h-48 divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-900">
      {#each pendingFiles as entry (entry.id)}
        <li class="flex items-center justify-between gap-3 py-1.5">
          <span class="min-w-0 break-all text-xs text-zinc-600 dark:text-zinc-400">{entry.file.name}</span>
          <button type="button" aria-label={`Remove ${entry.file.name} from queue`} onclick={() => removeQueuedFile(entry.id)} class="shrink-0 rounded-ui border border-zinc-300 px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900">Remove</button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if uploading}
    <button type="button" id="library-rom-upload-cancel" disabled={canceling} onclick={requestCancellation} class="mt-2 rounded-ui border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900">Cancel upload</button>
  {/if}
  <p role="status" aria-live="polite" class="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{message}</p>
  {#if errorMessage}
    <p role="alert" class="mt-2 rounded-ui bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-600/20 dark:bg-red-950 dark:text-red-200">{errorMessage}</p>
  {/if}
  <dialog bind:this={cancellationDialog} aria-labelledby="rom-cancel-title" aria-describedby="rom-cancel-description" oncancel={() => { cancelTarget = undefined; }} class="m-auto w-[calc(100%-2rem)] max-w-md rounded-ui border border-zinc-200 bg-white p-6 text-zinc-900 shadow-lg backdrop:bg-black/50 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50">
    <h3 id="rom-cancel-title" class="text-lg font-semibold">Cancel upload?</h3>
    <p id="rom-cancel-description" class="mt-2 wrap-break-word text-sm text-zinc-600 dark:text-zinc-400">Stop only {cancelTarget?.file.name ?? "the current file"} and continue with the remaining files, or cancel the entire queue? Completed files will be kept.</p>
    <div class="mt-5 flex flex-col gap-2">
      <button type="button" onclick={() => cancelUpload("current")} class="rounded-ui bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300">Cancel current file only</button>
      <button type="button" onclick={() => cancelUpload("queue")} class="rounded-ui border border-red-300 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950">Cancel entire queue</button>
      <button type="button" onclick={closeCancellationDialog} class="rounded-ui px-3 py-2 text-sm font-medium text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900">Keep uploading</button>
    </div>
  </dialog>
</div>
