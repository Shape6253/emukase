<script lang="ts">
  import { onDestroy } from "svelte";
  import { webAdbSupport } from "./adb/web-adb";
  import { formatAndroidLabel } from "./adb/android-label";
  import { formatDisplays } from "./adb/display";
  import LibrarySetup from "./LibrarySetup.svelte";
  import type { LibrarySettings } from "./library-settings.svelte";
  import type { DeviceState } from "./device-state.svelte";
  import type { PageRoute } from "./route.svelte";

  let { device, settings, route }: { device: DeviceState; settings: LibrarySettings; route: PageRoute } = $props();

  const initialHelpText =
    "Enable USB debugging on your Android device and connect it by USB. Authorize this computer when Android asks.";

  const support = webAdbSupport();

  $effect(() => {
    if (!device.connected) settings.open = false;
  });

  const chipsetLabel = $derived.by(() => {
    const info = device.info;
    if (!info) return "—";
    const soc = info.hardware?.soc && info.hardware.soc !== "unknown" ? info.hardware.soc : "CPU/SoC not reported";
    const gpu = info.hardware?.gpu && info.hardware.gpu !== "unknown" ? info.hardware.gpu : "GPU not reported";
    return `${soc} / ${gpu}`;
  });

  const buttonLabel = $derived(
    device.pending === "disconnecting"
      ? "Disconnecting…"
      : device.connection
        ? "Disconnect"
        : device.pending === "connecting"
          ? "Connecting…"
          : "Connect device",
  );

  function release(): void {
    device.release();
  }
  onDestroy(release);
</script>

<svelte:window onbeforeunload={release} />

{#snippet connectionButton()}
  <button
    type="button"
    id="connect-button"
    disabled={device.pending !== undefined || !support.supported}
    onclick={() => void device.connect()}
    class="inline-flex items-center rounded-ui px-4 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 {device.connection || device.pending === 'disconnecting'
      ? 'border border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900'
      : 'bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-50 dark:text-zinc-900 dark:hover:bg-zinc-200'}"
  >
    {buttonLabel}
  </button>
{/snippet}

<section aria-labelledby="device-connect-title" class="w-full rounded-ui border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h2 id="device-connect-title" class="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
      {device.connected ? "Connection established" : "Connect your device"}
    </h2>
    {#if device.connected}
      <div class="ml-auto flex shrink-0 items-center gap-2">
        <a
          href={device.pending !== undefined || device.setupRunning ? undefined : "#/files"}
          aria-label="Device files"
          title="Device files"
          aria-current={route === "files" ? "page" : undefined}
          aria-disabled={device.pending !== undefined || device.setupRunning || undefined}
          tabindex={device.pending !== undefined || device.setupRunning ? -1 : undefined}
          class="inline-flex size-9 items-center justify-center rounded-ui border border-zinc-300 text-zinc-500 transition hover:bg-zinc-100 aria-disabled:opacity-50 aria-[current=page]:bg-zinc-100 aria-[current=page]:text-zinc-900 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:aria-[current=page]:bg-zinc-800 dark:aria-[current=page]:text-zinc-50"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="size-4" aria-hidden="true">
            <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"></path>
          </svg>
        </a>
        <a
          href={device.pending !== undefined || device.setupRunning ? undefined : "#/apps"}
          aria-label="Installed apps"
          title="Installed apps"
          aria-current={route === "apps" ? "page" : undefined}
          aria-disabled={device.pending !== undefined || device.setupRunning || undefined}
          tabindex={device.pending !== undefined || device.setupRunning ? -1 : undefined}
          class="inline-flex size-9 items-center justify-center rounded-ui border border-zinc-300 text-zinc-500 transition hover:bg-zinc-100 aria-disabled:opacity-50 aria-[current=page]:bg-zinc-100 aria-[current=page]:text-zinc-900 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:aria-[current=page]:bg-zinc-800 dark:aria-[current=page]:text-zinc-50"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="size-4" aria-hidden="true">
            <rect x="4" y="4" width="6" height="6" rx="1.5"></rect>
            <rect x="14" y="4" width="6" height="6" rx="1.5"></rect>
            <rect x="4" y="14" width="6" height="6" rx="1.5"></rect>
            <rect x="14" y="14" width="6" height="6" rx="1.5"></rect>
          </svg>
        </a>
        <button
          type="button"
          id="library-settings-button"
          aria-label="Library folder settings"
          aria-expanded={settings.open}
          aria-controls="library-settings-body"
          disabled={device.pending !== undefined || device.setupRunning}
          onclick={() => (settings.open = !settings.open)}
          class="inline-flex size-9 items-center justify-center rounded-ui border border-zinc-300 text-zinc-500 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-900"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="size-4" aria-hidden="true">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
        {@render connectionButton()}
      </div>
    {/if}
  </div>

  {#if !device.connected}
    <p id="connection-help" class="mt-2 text-sm leading-6 text-zinc-600 dark:text-zinc-400">{initialHelpText}</p>
    <div class="mt-4 flex flex-wrap gap-2">
      {@render connectionButton()}
    </div>
  {/if}

  {#if !support.supported}
    <p class="mt-3 rounded-ui bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-950 dark:text-amber-200">
      {support.reason ?? "WebUSB is unavailable in this browser."} Use Chrome or Edge over HTTPS or localhost.
    </p>
  {/if}

  {#if device.info}
    <dl id="device-summary" class="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div class="rounded-ui border border-zinc-200 p-3 dark:border-zinc-800">
        <dt class="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Device</dt>
        <dd id="device-model" class="mt-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">{device.info.manufacturer ? `${device.info.manufacturer} ${device.info.model}` : device.info.model}</dd>
      </div>
      <div class="rounded-ui border border-zinc-200 p-3 dark:border-zinc-800">
        <dt class="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Android</dt>
        <dd id="device-android" class="mt-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">
          {formatAndroidLabel(device.info)}
        </dd>
      </div>
      <div class="rounded-ui border border-zinc-200 p-3 dark:border-zinc-800">
        <dt class="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Chipset / GPU</dt>
        <dd id="device-chipset" class="mt-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">{chipsetLabel}</dd>
      </div>
      <div class="rounded-ui border border-zinc-200 p-3 dark:border-zinc-800">
        <dt class="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Display</dt>
        <dd id="device-display" class="mt-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">
          {formatDisplays(device.info.displays ?? [])}
        </dd>
      </div>
    </dl>
  {/if}

  {#if device.statusText}
    <div id="status" role="status" aria-live="polite" class="mt-4 text-sm text-zinc-600 dark:text-zinc-400">
      {device.statusText}
    </div>
  {/if}
  {#if device.errorMessage}
    <div id="error" role="alert" class="mt-2 rounded-ui bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-600/20 dark:bg-red-950 dark:text-red-200">
      {device.errorMessage}
    </div>
  {/if}

  {#if device.connected}
    <LibrarySetup {device} {settings} />
  {/if}
</section>
