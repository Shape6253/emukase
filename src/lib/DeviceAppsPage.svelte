<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { installedAndroidPackages } from "./adb/android-package";
  import { AndroidUserChangedError, readAndroidUser } from "./adb/android-user";
  import { installLocalApk } from "./adb/local-apk";
  import type { DeviceConnection, DeviceState } from "./device-state.svelte";

  let { device }: { device: DeviceState } = $props();
  let packages = $state<string[]>([]);
  let loaded = $state(false);
  let loading = $state(false);
  let installConnection = $state.raw<DeviceConnection>();
  let dragging = $state(false);
  let query = $state("");
  let queue = $state<{ id: string; file: File }[]>([]);
  let currentName = $state("");
  let message = $state("");
  let errors = $state<string[]>([]);
  let refreshError = $state("");
  let input: HTMLInputElement | undefined = $state();
  let controller: AbortController | undefined;
  let scanController: AbortController | undefined;
  const installing = $derived(installConnection !== undefined && installConnection === device.connection);
  const unavailable = $derived(!device.connected || device.pending !== undefined || (device.setupRunning && !installing));
  const filteredPackages = $derived(packages.filter((name) => name.toLowerCase().includes(query.toLowerCase().trim())));
  const buttonClass = "rounded-ui border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900";

  function clearPackages(): void {
    packages = [];
    loaded = false;
  }

  $effect(() => {
    const connection = device.connection;
    untrack(() => {
      controller?.abort();
      scanController?.abort();
      clearPackages();
      message = "";
      errors = [];
      dragging = false;
      loading = false;
      refreshError = "";
      if (connection) void refresh();
    });
  });

  async function refresh(): Promise<void> {
    const connection = device.connection;
    if (!connection) return;
    scanController?.abort();
    const abort = new AbortController();
    scanController = abort;
    loading = true;
    refreshError = "";
    try {
      const { transport } = connection;
      const user = transport.androidUser ?? await readAndroidUser(transport, abort.signal);
      const result = await installedAndroidPackages(transport, user, abort.signal);
      if (device.connection !== connection || abort.signal.aborted) return;
      packages = [...result].sort((a, b) => a.localeCompare(b));
      loaded = true;
    } catch (error) {
      if (device.connection !== connection || abort.signal.aborted) return;
      if (error instanceof AndroidUserChangedError) clearPackages();
      refreshError = error instanceof Error ? error.message : String(error);
    } finally {
      if (scanController === abort) { scanController = undefined; loading = false; }
    }
  }

  async function install(files: File[]): Promise<void> {
    const connection = device.connection;
    if (unavailable || !connection || !files.length) return;
    if (files.some((file) => !/\.apk$/i.test(file.name))) {
      errors.push("Choose APK files. Folders and split APK archives are unsupported.");
      return;
    }
    queue.push(...files.map((file) => ({ id: crypto.randomUUID(), file })));
    if (installing) return;
    const abort = new AbortController();
    controller = abort;
    scanController?.abort();
    installConnection = connection;
    device.setupRunning = true;
    errors = [];
    message = "";
    let installed = 0;
    let interrupted = false;
    let profileChanged = false;
    try {
      const { transport } = connection;
      const user = transport.androidUser ?? await readAndroidUser(transport, abort.signal);
      while (queue.length) {
        abort.signal.throwIfAborted();
        if (device.connection !== connection) throw new Error("The Android device disconnected.");
        const entry = queue.shift();
        if (!entry) break;
        currentName = entry.file.name;
        try {
          await installLocalApk(transport, entry.file, user, abort.signal, () => { installed++; });
        } catch (error) {
          if (abort.signal.aborted || device.connection !== connection || error instanceof AndroidUserChangedError) throw error;
          errors.push(`${entry.file.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      interrupted = true;
      profileChanged = error instanceof AndroidUserChangedError;
      if (profileChanged && device.connection === connection) clearPackages();
      if (device.connection === connection && !abort.signal.aborted) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    } finally {
      controller = undefined;
      queue = [];
      currentName = "";
      installConnection = undefined;
      device.setupRunning = false;
      if (device.connection === connection && !abort.signal.aborted) {
        const count = `${installed} ${installed === 1 ? "APK" : "APKs"} installed.`;
        message = interrupted ? `APK installation interrupted. ${count}` : count;
        if (!profileChanged) await refresh();
      }
    }
  }

  function drop(event: DragEvent): void {
    event.preventDefault();
    dragging = false;
    if (unavailable || !event.dataTransfer) return;
    if (Array.from(event.dataTransfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
      errors.push("Choose APK files. Folders are unsupported.");
      return;
    }
    void install(Array.from(event.dataTransfer.files));
  }

  onDestroy(() => { controller?.abort(); scanController?.abort(); });
</script>

<section aria-labelledby="device-apps-title" class="rounded-ui border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
  <div class="flex items-center justify-between gap-3">
    <h2 id="device-apps-title" class="text-xl font-semibold tracking-tight">Installed apps</h2>
    <button type="button" disabled={unavailable || installing || loading} onclick={() => void refresh()} class={buttonClass}>Refresh</button>
  </div>
  {#if !device.connected}
    <p class="mt-3 text-sm text-zinc-600 dark:text-zinc-400">Connect your device to view and install apps.</p>
  {:else}
    <input bind:this={input} type="file" accept=".apk,application/vnd.android.package-archive" multiple disabled={unavailable} aria-label="Choose APK files" class="sr-only" tabindex="-1" onchange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; void install(files); }} />
    <button type="button" aria-disabled={unavailable} onclick={() => { if (!unavailable) input?.click(); }} ondragover={(event) => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = unavailable ? "none" : "copy"; dragging = !unavailable; }} ondragleave={() => dragging = false} ondrop={drop} class="mt-4 flex w-full flex-col items-center gap-1 rounded-ui border border-dashed px-4 py-5 text-center focus-visible:outline-2 focus-visible:outline-offset-2 {dragging ? 'border-zinc-500 bg-zinc-100 dark:border-zinc-400 dark:bg-zinc-900' : 'border-zinc-300 dark:border-zinc-700'} {unavailable ? 'cursor-not-allowed opacity-50' : 'hover:border-zinc-500 hover:bg-zinc-50 dark:hover:bg-zinc-900'}">
      <span class="text-sm font-medium">{installing ? "Drop more APK files here or click to add to the queue" : "Drop APK files here or click to choose"}</span>
      <span class="text-xs text-zinc-500 dark:text-zinc-400">Installs in the connected Android profile. Updates apply to every profile that has the app.</span>
    </button>
    {#if installing}
      <p role="status" class="mt-3 break-all text-sm text-zinc-600 dark:text-zinc-400">{currentName ? `Installing ${currentName}…` : "Preparing APK installation…"}</p>
      <progress aria-label="APK installation in progress" class="mt-2 h-1.5 w-full accent-zinc-700 dark:accent-zinc-300"></progress>
    {/if}
    {#if installing && queue.length}
      <ul aria-label="Queued APK files" class="mt-2 max-h-48 divide-y divide-zinc-100 overflow-auto dark:divide-zinc-900">
        {#each queue as entry (entry.id)}
          <li class="flex items-center justify-between gap-3 py-2">
            <span class="break-all text-xs text-zinc-600 dark:text-zinc-400">{entry.file.name}</span>
            <button type="button" aria-label={`Remove ${entry.file.name} from queue`} onclick={() => queue = queue.filter((item) => item.id !== entry.id)} class={buttonClass}>Remove</button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  {#if message}<p role="status" class="mt-3 text-sm text-zinc-600 dark:text-zinc-400">{message}</p>{/if}
  {#if errors.length || refreshError}
    <div role="alert" class="mt-3 space-y-1 break-words rounded-ui bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">
      {#each errors as error}<p>{error}</p>{/each}
      {#if refreshError}<p>{refreshError}</p>{/if}
    </div>
  {/if}
  {#if device.connected}
    <label for="device-app-search" class="mt-5 block text-xs font-medium text-zinc-600 dark:text-zinc-400">Search by package name</label>
    <input id="device-app-search" type="search" bind:value={query} class="mt-1 w-full rounded-ui border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950" />
    {#if loading}<p role="status" class="mt-3 text-sm text-zinc-500 dark:text-zinc-400">Loading installed apps…</p>{/if}
    {#if loaded}
      <p class="mt-3 text-xs text-zinc-500 dark:text-zinc-400">{filteredPackages.length} of {packages.length} installed packages, including system apps.</p>
      <ul aria-label="Installed packages" class="mt-2 max-h-[32rem] overflow-auto rounded-ui border border-zinc-200 dark:border-zinc-800">
        {#each filteredPackages as name (name)}<li class="break-all px-3 py-2 font-mono text-xs odd:bg-zinc-50 dark:odd:bg-zinc-900/60">{name}</li>{/each}
      </ul>
      {#if !filteredPackages.length}<p class="mt-3 text-sm text-zinc-500 dark:text-zinc-400">No matching apps.</p>{/if}
    {/if}
  {/if}
</section>
