<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import RomFiles from "./RomFiles.svelte";
  import RomUpload from "./RomUpload.svelte";
  import { AndroidUserChangedError, primaryStorageForUser } from "./adb/android-user";
  import { listDeviceDirectory, type DeviceDirectory } from "./adb/device-files";
  import { isSharedStorageChild, readDeviceStorage, type DeviceStorage } from "./adb/device-storage";
  import type { DeviceState } from "./device-state.svelte";
  import type { LibrarySettings } from "./library-settings.svelte";

  let { device, settings }: { device: DeviceState; settings: LibrarySettings } = $props();
  let listing = $state<DeviceDirectory>();
  let path = $state("");
  let loading = $state(false);
  let errorMessage = $state("");
  let controller: AbortController | undefined;
  let storage = $state<DeviceStorage>();
  let storageController: AbortController | undefined;
  const unavailable = $derived(!device.connected || device.pending !== undefined || device.setupRunning || loading);
  const currentDirectory = $derived(listing?.path);
  const uploadNeedsSubfolder = $derived(listing !== undefined
    && listing.path === primaryStorageForUser(listing.androidUser) && !listing.directWritable);
  const removableFolderReadOnly = $derived(listing !== undefined && !listing.directWritable
    && /^\/storage\/(?!emulated(?:\/|$)|self(?:\/|$))[A-Za-z0-9-]+(?:\/|$)/.test(listing.path));
  const files = $derived.by(() => {
    const current = listing;
    if (!current) return [];
    const internal = primaryStorageForUser(current.androidUser);
    const prefix = current.path === "/" ? "/" : `${current.path}/`;
    return current.entries.map((entry) => {
      let readOnlyReason: string | undefined;
      if (!isSharedStorageChild(prefix + entry.name, internal)) {
        readOnlyReason = "Storage roots and system folders cannot be changed";
      } else if (removableFolderReadOnly) {
        readOnlyReason = "This removable storage folder is read-only";
      } else if (current.fromIndex && entry.directory) {
        readOnlyReason = "Folder changes require direct access";
      }
      return { relativePath: entry.name, bytes: entry.bytes, directory: entry.directory, readOnlyReason };
    });
  });
  const breadcrumbs = $derived(listing?.path.split("/").filter(Boolean).map((name, index, parts) => ({ name, path: `/${parts.slice(0, index + 1).join("/")}` })) ?? []);
  const buttonBase = "rounded-ui border border-zinc-300 text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900";
  const buttonClass = `${buttonBase} px-3 py-1.5 text-xs font-medium`;
  const iconButtonClass = `${buttonBase} inline-flex size-8 items-center justify-center`;

  $effect(() => {
    const connection = device.connection;
    const ready = device.pending === undefined;
    untrack(() => {
      controller?.abort();
      storageController?.abort();
      storage = undefined;
      listing = undefined;
      path = "";
      loading = false;
      errorMessage = "";
      if (connection && ready) refresh();
    });
  });

  async function scanStorage(): Promise<void> {
    const connection = device.connection;
    if (!connection) return;
    storageController?.abort();
    const abort = new AbortController();
    storageController = abort;
    try {
      const result = await readDeviceStorage(connection.transport, abort.signal);
      if (device.connection === connection && !abort.signal.aborted) storage = result;
    } catch (error) {
      if (device.connection === connection && !abort.signal.aborted) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (storageController === abort) storageController = undefined;
    }
  }

  async function open(requested?: string, refreshStorage = false): Promise<void> {
    const connection = device.connection;
    if (!connection || device.pending !== undefined || device.setupRunning) return;
    controller?.abort();
    const abort = new AbortController();
    controller = abort;
    loading = true;
    errorMessage = "";
    void connection.disconnected.then(() => abort.abort());
    try {
      if (refreshStorage) void scanStorage();
      const result = await listDeviceDirectory(connection.transport, requested, abort.signal);
      if (controller !== abort || abort.signal.aborted || device.connection !== connection) return;
      listing = result;
      path = result.path;
    } catch (error) {
      if (controller === abort && device.connection === connection && !abort.signal.aborted) {
        if (error instanceof AndroidUserChangedError) {
          storageController?.abort();
          storage = undefined;
          listing = undefined;
          path = "";
        }
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (controller === abort) {
        controller = undefined;
        loading = false;
      }
    }
  }

  function refresh(): void {
    void open(listing?.path, true);
  }

  function openChild(name: string): void {
    if (currentDirectory !== undefined) void open(`${currentDirectory === "/" ? "" : currentDirectory}/${name}`);
  }

  onDestroy(() => { controller?.abort(); storageController?.abort(); });
</script>

<section aria-labelledby="device-files-title" class="rounded-ui border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h2 id="device-files-title" class="text-xl font-semibold tracking-tight">Device files</h2>
    <div class="ml-auto flex items-center gap-2">
      <button type="button" disabled={unavailable || !storage} onclick={() => { if (storage) void open(storage.internal); }} aria-label="Device storage root" title="Device storage root" class={iconButtonClass}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="size-4" aria-hidden="true">
          <path d="M8.5 7h7a4.5 4.5 0 0 1 4.43 3.71l.55 3.3A2.62 2.62 0 0 1 17.9 17a2.6 2.6 0 0 1-2.12-1.1L14.7 15H9.3l-1.08 1.4A2.6 2.6 0 0 1 6.1 17a2.62 2.62 0 0 1-2.58-2.99l.55-3.3A4.5 4.5 0 0 1 8.5 7Z"></path>
          <path d="M7.5 10v3M6 11.5h3"></path>
          <path d="M15.5 10.5h.01M17.5 12.5h.01"></path>
        </svg>
      </button>
      <button type="button" disabled={unavailable || !storage?.sdCard} onclick={() => { if (storage?.sdCard) void open(storage.sdCard); }} aria-label="SD card home" title={storage?.sdCard ? "SD card home" : storage?.sdCardDetection === "available" ? "No mounted SD card" : "SD card information unavailable"} class={iconButtonClass}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="size-4" aria-hidden="true"><path d="M8 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7l4-4ZM8 8V5m4 3V5m4 3V5M8 13h8v5H8z"></path></svg>
      </button>
      <button type="button" disabled={unavailable} onclick={refresh} class={buttonClass}>Refresh</button>
    </div>
  </div>
  {#if !device.connected}
    <p class="mt-3 text-sm text-zinc-600 dark:text-zinc-400">Connect your device to browse its files.</p>
  {:else}
    <form class="mt-4 flex gap-2" onsubmit={(event) => { event.preventDefault(); void open(path.trim()); }}>
      <label for="device-folder-path" class="sr-only">Android folder path</label>
      <input id="device-folder-path" bind:value={path} disabled={unavailable} required placeholder="/storage/emulated/0" class="min-w-0 flex-1 rounded-ui border border-zinc-300 bg-white px-3 py-2 font-mono text-xs disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950" />
      <button type="submit" disabled={unavailable || !path.trim()} class={buttonClass}>Open</button>
    </form>
    {#if listing && currentDirectory !== undefined}
      <nav aria-label="Folder path" class="mt-3 flex flex-wrap items-center gap-1 text-xs">
        <button type="button" disabled={unavailable} onclick={() => void open("/")} class="rounded-ui px-1.5 py-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800">/</button>
        {#each breadcrumbs as crumb, index}
          {#if index > 0}<span aria-hidden="true" class="text-zinc-400">/</span>{/if}
          <button type="button" disabled={unavailable} aria-current={crumb.path === listing.path ? "location" : undefined} onclick={() => void open(crumb.path)} class="max-w-full break-all rounded-ui px-1.5 py-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800">{crumb.name}</button>
        {/each}
      </nav>
      {#if listing.fromIndex}
        <p class="mt-2 text-xs text-amber-800 dark:text-amber-200">Showing Android’s file index. Folder changes require direct access. Recent changes may take time to appear.</p>
      {/if}
      {#if listing.path !== "/"}
        <button type="button" disabled={unavailable} onclick={() => void open(listing?.path.slice(0, listing.path.lastIndexOf("/")) || "/")} aria-label="Parent folder" class="mt-3 {buttonClass}">..</button>
      {/if}
      <RomFiles {device} {settings} {files} directory={currentDirectory} androidUser={listing.androidUser} disabled={unavailable} onComplete={refresh} onOpenDirectory={openChild} />
      {#if !listing.entries.length}<p class="mt-3 text-sm text-zinc-500 dark:text-zinc-400">This folder is empty.</p>{/if}
      {#if currentDirectory === primaryStorageForUser(listing.androidUser) || currentDirectory === storage?.sdCard || isSharedStorageChild(currentDirectory, primaryStorageForUser(listing.androidUser))}
        <RomUpload {device} {settings} directory={currentDirectory} androidUser={listing.androidUser} disabled={unavailable || uploadNeedsSubfolder || removableFolderReadOnly} onComplete={refresh} />
        {#if uploadNeedsSubfolder}
          <p class="mt-2 text-xs text-zinc-500 dark:text-zinc-400">Open a subfolder to upload files. Android blocks direct writes to this storage root.</p>
        {:else if removableFolderReadOnly}
          <p class="mt-2 text-xs text-zinc-500 dark:text-zinc-400">This removable storage folder is read-only.</p>
        {/if}
      {/if}
      <p class="mt-3 text-xs text-zinc-500 dark:text-zinc-400">Private and system folders may be restricted by Android.</p>
    {/if}
    {#if loading}<p role="status" class="mt-3 text-sm text-zinc-500 dark:text-zinc-400">Loading folder…</p>{/if}
    {#if errorMessage}<p role="alert" class="mt-3 wrap-break-word rounded-ui bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">{errorMessage}</p>{/if}
  {/if}
</section>
