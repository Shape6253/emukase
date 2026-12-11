import { AndroidUiStateChangedError, assertAndroidUiSnapshot, type AndroidUiSnapshot, type AndroidUiNode } from "./android-ui";
import { clickAndroidUiNode, focusAndroidUiNode, type AndroidDocumentActionGuard } from "./android-ui-action";
import { emulatorNodeVisible, uiDescendant, uiNode, uiWithin, type EmulatorUiContext } from "./emulator-ui";
import { shellCommand } from "./transport";
import { documentSearchPrefix } from "./android-document-prefix";

export function focusedAndroidDocument(snapshot: AndroidUiSnapshot, picker: string): AndroidUiNode | undefined {
  const focused = snapshot.nodes.filter((node) => node.focused);
  const node = focused[0];
  if (focused.length !== 1 || !node?.enabled || node.packageName !== picker || /EditText/.test(node.className)
    || !uiDescendant(snapshot, node, `${picker}:id/dir_list`)) return undefined;
  const titles = snapshot.nodes.filter((title) => title.resourceId === "android:id/title"
    && title.packageName === picker && uiDescendant(snapshot, title, `${picker}:id/dir_list`)
    && (uiWithin(snapshot, title, node) || uiWithin(snapshot, node, title)));
  return titles.length === 1 ? titles[0] : undefined;
}

export function exactAndroidDocumentFocus(snapshot: AndroidUiSnapshot, picker: string, name: string): boolean {
  const matches = snapshot.nodes.filter((node) => node.resourceId === "android:id/title" && node.text === name
    && node.packageName === picker && uiDescendant(snapshot, node, `${picker}:id/dir_list`));
  return matches.length === 1 && matches[0] === focusedAndroidDocument(snapshot, picker);
}

/** Directory navigation only. The caller must observe the resulting directory,
 * since ENTER can merely finish an active DocumentsUI title search. */
export async function activateFocusedAndroidDocument(
  context: EmulatorUiContext, picker: string, snapshot: AndroidUiSnapshot, name: string, document?: AndroidDocumentActionGuard,
): Promise<boolean> {
  if (!exactAndroidDocumentFocus(snapshot, picker, name)) return false;
  await context.ensureUnlocked();
  try {
    const node = focusedAndroidDocument(snapshot, picker);
    if (node && await clickAndroidUiNode(context.device, context.user, snapshot, node, context.signal, document, true)) return true;
    await assertAndroidUiSnapshot(context.device, context.user, snapshot, context.signal);
  } catch (error) {
    if (error instanceof AndroidUiStateChangedError) return false;
    throw error;
  }
  context.signal?.throwIfAborted();
  const output = await context.device.shell(shellCommand("input", "keyevent", "KEYCODE_ENTER"));
  if (/Error:|Exception|Permission Denial/i.test(output)) throw new Error("Android rejected document directory activation.");
  context.signal?.throwIfAborted();
  return true;
}

/** AOSP TitleSearchHelper indexes offscreen names. Use a short prefix to
 * approach the row; the caller still requires its exact name before selection. */
export async function focusAndroidDocument(
  context: EmulatorUiContext, picker: string, snapshot: AndroidUiSnapshot, name: string,
  observe: () => Promise<AndroidUiSnapshot>, directory: string,
  document?: AndroidDocumentActionGuard, stopAtVisibleRow = false,
): Promise<"searched" | "retry" | "unavailable"> {
  // Android `input text` interprets spaces/%s. Other names keep row navigation.
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name) || snapshot.nodes.some((node) => node.focused && /EditText/.test(node.className))) return "unavailable";
  const list = uiNode(snapshot, `${picker}:id/dir_list`);
  // RecyclerView can report GridView as its accessibility class. Both support
  // DocumentsUI's title search, including names outside the visible viewport.
  if (list?.className !== "android.widget.GridView" && !list?.className.endsWith("RecyclerView")) return "unavailable";
  const titles = snapshot.nodes.filter((node) => node.resourceId === "android:id/title"
    && uiDescendant(snapshot, node, `${picker}:id/dir_list`));
  if (!titles.length) return "retry";
  const rowVisible = (): boolean => stopAtVisibleRow && snapshot.nodes.some((node) =>
    node.resourceId === "android:id/title" && node.text === name && uiDescendant(snapshot, node, `${picker}:id/dir_list`)
    && emulatorNodeVisible(snapshot, node));
  const input = async (...args: string[]): Promise<boolean> => {
    await context.ensureUnlocked();
    try {
      await assertAndroidUiSnapshot(context.device, context.user, snapshot, context.signal);
    } catch (error) {
      if (!(error instanceof AndroidUiStateChangedError)) throw error;
      snapshot = await observe();
      return false;
    }
    const output = await context.device.shell(shellCommand("input", ...args));
    if (/Error:|Exception|Permission Denial/i.test(output)) throw new Error("Android rejected document keyboard navigation.");
    snapshot = await observe();
    if (args[0] === "text") {
      // Title search scrolls asynchronously. Observe its settled row before the
      // caller chooses between exact activation and the scrolling fallback.
      for (let attempt = 0; attempt < 6 && !rowVisible() && !exactAndroidDocumentFocus(snapshot, picker, name); attempt++) {
        const previous = JSON.stringify(snapshot);
        snapshot = await observe();
        if (JSON.stringify(snapshot) === previous) break;
      }
    }
    return true;
  };
  const listFocused = (): boolean => !!focusedAndroidDocument(snapshot, picker)
    || snapshot.nodes.some((node) => node.focused && node.resourceId === `${picker}:id/dir_list`);
  // Directional input clears a retained title query before another prefix.
  if (listFocused()) {
    if (!await input("keyevent", "KEYCODE_DPAD_DOWN")) return "retry";
  }
  else if (document) {
    const first = titles.find((node) => emulatorNodeVisible(snapshot, node));
    if (first) {
      try {
        if (await focusAndroidUiNode(context.device, context.user, snapshot, first, context.signal, document)) snapshot = await observe();
      } catch (error) {
        if (!(error instanceof AndroidUiStateChangedError)) throw error;
        await observe();
        return "retry";
      }
    }
  }
  // The tree picker's privacy notice initially owns focus; DOWN stays there.
  for (let attempt = 0; attempt < 3 && !listFocused(); attempt++) {
    const noticeFocused = snapshot.nodes.some((node) => node.focused && node.resourceId === `${picker}:id/action_button`);
    if (!await input("keyevent", noticeFocused ? "KEYCODE_TAB" : "KEYCODE_DPAD_DOWN")) return "retry";
  }
  if (!listFocused()) return "unavailable";
  // Uniqueness never overrides the highlighter's shortest-row safety limit.
  const prefix = await documentSearchPrefix(context, directory, name);
  if (!prefix) return "unavailable";
  // Title search ignores case, but `input text` sends SHIFT for capitals and
  // that key event restarts the search, so "RO" matches "RetroHrai" not "ROMs".
  return await input("text", prefix.toLowerCase()) ? "searched" : "retry";
}

export async function stepAndroidDocumentFocus(
  context: EmulatorUiContext, picker: string, snapshot: AndroidUiSnapshot, name: string,
): Promise<boolean> {
  const list = uiNode(snapshot, `${picker}:id/dir_list`);
  const gridAccessibility = list?.className === "android.widget.GridView";
  if (!gridAccessibility && !list?.className.endsWith("RecyclerView")) return false;
  if (snapshot.nodes.some((node) => node.focused && /EditText/.test(node.className))) return false;
  const focused = focusedAndroidDocument(snapshot, picker);
  // GridView can be RecyclerView's accessibility class. An unreported native
  // selection is not enough to keep sending keys; return to observed scrolling.
  if (!focused) return false;
  const target = snapshot.nodes.find((node) => node.resourceId === "android:id/title" && node.text === name
    && uiDescendant(snapshot, node, `${picker}:id/dir_list`));
  const header = uiNode(snapshot, `${picker}:id/app_bar`);
  const clippedAbove = target && header && target.bounds[1] < header.bounds[3];
  const key = clippedAbove ? "KEYCODE_DPAD_UP" : "KEYCODE_DPAD_DOWN";
  const levels = new Set(snapshot.nodes.filter((node) => node.resourceId === "android:id/title"
    && uiDescendant(snapshot, node, `${picker}:id/dir_list`) && emulatorNodeVisible(snapshot, node)).map((node) => node.bounds[1]));
  const count = gridAccessibility ? 1 : Math.max(1, Math.min(3, Math.floor(levels.size / 2)));
  await context.ensureUnlocked();
  try {
    await assertAndroidUiSnapshot(context.device, context.user, snapshot, context.signal);
  } catch (error) {
    if (error instanceof AndroidUiStateChangedError) return true;
    throw error;
  }
  const output = await context.device.shell(shellCommand("input", "keyevent", ...Array<string>(count).fill(key)));
  if (/Error:|Exception|Permission Denial/i.test(output)) throw new Error("Android rejected document focus navigation.");
  return true;
}
