import { assertAndroidUser, userScopedDevice } from "./android-user";
import { captureAndroidUi } from "./android-ui-dump";
import { androidScreenState, DeviceUnlockRequiredError } from "./device-awake";
import { checkAbort } from "./setup-events";
import { shellCommand, type DeviceTransport } from "./transport";

export interface AndroidUiNode {
  packageName: string;
  text: string;
  description: string;
  resourceId: string;
  className: string;
  bounds: readonly [number, number, number, number];
  parent: number | null;
  enabled: boolean;
  clickable: boolean;
  focusable: boolean;
  focused: boolean;
  scrollable: boolean;
  checked: boolean;
  selected: boolean;
}

export interface AndroidUiSnapshot {
  nodes: readonly AndroidUiNode[];
  rotation: number;
  user: number;
  component: string;
  /** Accessibility window identity supplied by the shipped helper. */
  windowId?: number;
  /** Present when Eden's visible wizard item was stable during the dump. */
  edenSetupPage?: { index: number; complete: boolean };
}

export class AndroidUiStateChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AndroidUiStateChangedError";
  }
}

function xmlText(value: string): string {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/.test(value)) {
    throw new Error("Android UI contains an invalid XML entity.");
  }
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, entity: string) => {
    const names: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    if (!entity.startsWith("#")) return names[entity] ?? "";
    const code = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (!Number.isSafeInteger(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
      || (code < 0x20 && ![9, 10, 13].includes(code))) {
      throw new Error("Android UI contains an invalid XML character.");
    }
    return String.fromCodePoint(code);
  });
}

function attributes(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  const attribute = /\s+([A-Za-z][\w:-]*)\s*=\s*(["'])(.*?)\2/gy;
  let offset = 0;
  while (source.slice(offset).trim()) {
    attribute.lastIndex = offset;
    const match = attribute.exec(source);
    if (!match || match[1] === undefined || match[3] === undefined || Object.hasOwn(result, match[1])) {
      throw new Error("Android UI contains invalid XML attributes.");
    }
    result[match[1]] = xmlText(match[3]);
    offset = attribute.lastIndex;
  }
  return result;
}

function uiBoolean(values: Record<string, string>, key: string): boolean {
  if (values[key] !== "true" && values[key] !== "false") {
    throw new Error(`Android UI is missing ${key} state.`);
  }
  return values[key] === "true";
}

function uiNode(values: Record<string, string>, parent: number | null): AndroidUiNode {
  const bounds = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(values.bounds ?? "");
  if (!bounds) throw new Error("Android UI contains invalid bounds.");
  const coordinates = bounds.slice(1).map(Number);
  const [left, top, right, bottom] = coordinates;
  if (left === undefined || top === undefined || right === undefined || bottom === undefined
    || coordinates.some((value) => !Number.isSafeInteger(value) || Math.abs(value) > 100_000)) {
    throw new Error("Android UI contains invalid bounds.");
  }
  if (right < left || bottom < top) throw new AndroidUiStateChangedError("Android is changing its control bounds.");
  for (const key of ["package", "text", "content-desc", "resource-id", "class"]) {
    if (values[key] === undefined) throw new Error(`Android UI is missing ${key}.`);
  }
  return {
    packageName: values.package ?? "", text: values.text ?? "", description: values["content-desc"] ?? "",
    resourceId: values["resource-id"] ?? "", className: values.class ?? "", bounds: [left, top, right, bottom], parent,
    enabled: uiBoolean(values, "enabled"), clickable: uiBoolean(values, "clickable"),
    focusable: uiBoolean(values, "focusable"), focused: uiBoolean(values, "focused"),
    scrollable: uiBoolean(values, "scrollable"), checked: uiBoolean(values, "checked"),
    selected: uiBoolean(values, "selected"),
  };
}

export function parseAndroidUi(xml: string): { nodes: AndroidUiNode[]; rotation: number } {
  if (xml.length > 2_097_152 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(xml)) {
    throw new Error("Android UI hierarchy is invalid or too large.");
  }
  const source = xml.trim().replace(/^<\?xml\s+[^<>]*\?>\s*/, "");
  const nodes: AndroidUiNode[] = [];
  const stack: number[] = [];
  let rotation: number | undefined;
  let open = false;
  let closed = false;
  let offset = 0;
  const token = /<[^<>]+>|[^<]+/gy;
  while (offset < source.length) {
    token.lastIndex = offset;
    const match = token.exec(source);
    if (!match) throw new Error("Android UI contains malformed XML.");
    offset = token.lastIndex;
    const value = match[0];
    if (!value.startsWith("<")) {
      if (value.trim()) throw new Error("Android UI contains unexpected XML text.");
    } else if (/^<hierarchy\s/.test(value)) {
      if (open || closed) throw new Error("Android UI contains multiple hierarchies.");
      const values = attributes(value.slice("<hierarchy".length, -1));
      if (!/^[0-3]$/.test(values.rotation ?? "")) throw new Error("Android UI rotation is invalid.");
      rotation = Number(values.rotation);
      open = true;
    } else if (value === "</hierarchy>") {
      if (!open || stack.length || closed) throw new Error("Android UI hierarchy is incomplete.");
      open = false;
      closed = true;
    } else if (value === "</node>") {
      if (!open || !stack.length) throw new Error("Android UI contains an unmatched closing node.");
      stack.pop();
    } else if (/^<node\s/.test(value)) {
      if (!open || closed || nodes.length >= 8192 || stack.length >= 64) {
        throw new Error("Android UI node hierarchy is invalid or too large.");
      }
      const selfClosing = /\/\s*>$/.test(value);
      const body = value.slice("<node".length, -1).replace(/\/\s*$/, "");
      nodes.push(uiNode(attributes(body), stack.at(-1) ?? null));
      if (!selfClosing) stack.push(nodes.length - 1);
    } else {
      throw new Error("Android UI contains unsupported XML.");
    }
  }
  if (!closed || open || stack.length || rotation === undefined || !nodes.length) {
    throw new Error("Android UI hierarchy is incomplete.");
  }
  return { nodes, rotation };
}

function normalizeComponent(component: string): string {
  const [packageName, activity] = component.split("/");
  return activity?.startsWith(".") ? `${packageName}/${packageName}${activity}` : component;
}

export function androidUiForegroundFromOutput(output: string, user: number): string {
  if (output.length > 4_194_304 || !Number.isSafeInteger(user) || user < 0) {
    throw new Error("Android foreground window output is invalid.");
  }
  let current = output;
  const history = /^WINDOW MANAGER LAST ANR \(dumpsys window lastanr\)\r?$/m.exec(output);
  if (history) {
    // Cached ANR state includes its own display section and focus identifiers.
    const live = /^WINDOW MANAGER POLICY STATE \(dumpsys window policy\)\r?$/m.exec(output.slice(history.index));
    if (!live) throw new Error("Android current window state was not confirmed.");
    current = output.slice(history.index + live.index);
  }
  const topDisplays = [...current.matchAll(/\bmTopFocusedDisplayId=([^\s]+)/g)];
  if (topDisplays.some((match) => match[1] !== "0")) {
    throw new Error("Android UI setup requires the primary display to have focus.");
  }
  const displays = [...current.matchAll(/^\s*Display:\s*mDisplayId=(\d+)\b[^\r\n]*/gm)];
  let primary = current;
  if (displays.length) {
    const matches = displays.flatMap((match, index) => match[1] === "0" ? [index] : []);
    const index = matches[0];
    if (matches.length !== 1 || index === undefined) throw new Error("Android primary display was not confirmed.");
    const heading = displays[index];
    if (!heading) throw new Error("Android primary display was not confirmed.");
    primary = current.slice(heading.index, displays[index + 1]?.index ?? current.length);
  }
  // Android 8/9 report focus in the global WINDOWS section after all displays.
  const windows = /^WINDOW MANAGER WINDOWS \(dumpsys window windows\)\r?$/m.exec(current);
  if (!topDisplays.length && windows && !/\bmCurrentFocus=/.test(primary)) primary = current.slice(windows.index);
  const lines = [...primary.matchAll(/\bmCurrentFocus=[^\r\n]*/g)];
  if (lines.length === 1 && /^mCurrentFocus=null\s*$/.test(lines[0]?.[0] ?? "")) {
    throw new AndroidUiStateChangedError("Android is changing its foreground window.");
  }
  if (lines.length === 1 && /^mCurrentFocus=Window\{[a-f\d]+\s+u0\s+NotificationShade\}\s*$/.test(lines[0]?.[0] ?? "")) {
    throw new AndroidUiStateChangedError("Android's notification shade is covering the app.");
  }
  const popup = lines.length === 1 ? /^mCurrentFocus=Window\{([a-f\d]+)\s+u(\d+)\s+(?:PopupWindow:[a-f\d]+|Pop-Up Window)\}\s*$/.exec(lines[0]?.[0] ?? "") : undefined;
  if (popup && Number(popup[2]) === user) {
    // App overflow menus use a child window instead of an activity component.
    // Resolve only this exact focused window and verify its owner and parent.
    const records = current.split(/(?=^\s*Window #\d+ Window\{)/m).filter((block) =>
      new RegExp(`^\\s*Window #\\d+ Window\\{${popup[1]} u${user} (?:PopupWindow:[a-f\\d]+|Pop-Up Window)\\}`).test(block));
    const block = records.length === 1 ? records[0] : undefined;
    const owner = block ? /\bmOwnerUid=(\d+)\b[^\r\n]*\bpackage=([\w.]+)/.exec(block) : undefined;
    const parent = block ? /\bmParentWindow=Window\{[a-f\d]+ u(\d+) ([\w.$]+\/[\w.$]+)\}/.exec(block) : undefined;
    const display = block ? /\bmDisplayId=(\d+)\b/.exec(block)?.[1] : undefined;
    if (owner?.[1] && owner[2] && parent?.[2] && display === "0" && Number(parent[1]) === user
      && Math.floor(Number(owner[1]) / 100_000) === user && parent[2].split("/")[0] === owner[2]) {
      return normalizeComponent(parent[2]);
    }
    throw new Error("Android popup window ownership was not confirmed.");
  }
  const titled = lines.length === 1 && !/\bu\d+\s+[\w.$]+\/[\w.$]+\}/.test(lines[0]?.[0] ?? "")
    ? /^mCurrentFocus=Window\{([a-f\d]+)\s+u(\d+)\s+[^\r\n{}]+\}\s*$/.exec(lines[0]?.[0] ?? "") : undefined;
  if (titled && Number(titled[2]) === user) {
    // App dialogs may title their window instead of naming the activity.
    // Accept only an application window in the focused activity's task.
    const records = current.split(/(?=^\s*Window #\d+ Window\{)/m).filter((block) =>
      new RegExp(`^\\s*Window #\\d+ Window\\{${titled[1]} u${user} `).test(block));
    const block = records.length === 1 ? records[0] : undefined;
    const owner = block ? /\bmOwnerUid=(\d+)\b[^\r\n]*\bpackage=([\w.]+)/.exec(block) : undefined;
    const placement = block ? /\bmDisplayId=(\d+) rootTaskId=(\d+)\b/.exec(block) : undefined;
    const apps = [...primary.matchAll(/\bmFocusedApp=ActivityRecord\{[a-f\d]+ u(\d+) ([\w.$]+\/[\w.$]+) t(\d+)\}/g)];
    const activity = apps.length === 1 ? apps[0] : undefined;
    if (owner?.[1] && owner[2] && activity?.[2] && placement?.[1] === "0" && placement[2] === activity[3] && Number(activity[1]) === user
      && /\bty=APPLICATION\b/.test(block ?? "") && Math.floor(Number(owner[1]) / 100_000) === user && activity[2].split("/")[0] === owner[2]) {
      return normalizeComponent(activity[2]);
    }
    throw new Error("Android dialog window ownership was not confirmed.");
  }
  const focused = lines.map((line) => /\bu(\d+)\s+([\w.$]+\/[\w.$]+)/.exec(line[0]));
  if (focused.length !== 1 || focused.some((match) => !match || Number(match[1]) !== user)) {
    throw new Error("Android foreground window was not confirmed for this profile.");
  }
  const component = focused[0]?.[2];
  if (!component) throw new Error("Android foreground window is ambiguous.");
  return normalizeComponent(component);
}

export async function androidUiForeground(device: DeviceTransport, user: number, signal?: AbortSignal): Promise<string> {
  const scoped = userScopedDevice(device, user, signal);
  const component = androidUiForegroundFromOutput(await scoped.shell(shellCommand("dumpsys", "window")), user);
  await assertAndroidUser(scoped, user, signal);
  return component;
}

export async function readAndroidUi(device: DeviceTransport, user: number, signal?: AbortSignal): Promise<AndroidUiSnapshot> {
  const captured = await captureAndroidUi(device, user, signal);
  if (captured.userBefore.trim() !== String(user) || captured.userAfter.trim() !== String(user)) {
    throw new Error("Android user changed while reading its UI.");
  }
  const state = androidScreenState(captured.power, captured.policy, user);
  if (!state.awake || state.locked) throw new DeviceUnlockRequiredError();
  const component = androidUiForegroundFromOutput(captured.foregroundBefore, user);
  const dumped = captured.dump.split(/\r?\n/).some((line) => [
    `UI hierarchy dumped to: ${captured.path}`, `UI hierchary dumped to: ${captured.path}`,
  ].includes(line.trim()));
  if (!dumped) {
    if (/ERROR: (?:could not get idle state\.|null root node returned by UiTestAutomationBridge\.)/.test(captured.dump)) {
      throw new AndroidUiStateChangedError("Android UI is not ready for a hierarchy snapshot.");
    }
    const failure = /^ERROR: Android UI snapshot failed \(([A-Za-z]+Exception)\)\.$/m.exec(captured.dump)?.[1];
    if (failure === "InvocationTargetException") {
      throw new AndroidUiStateChangedError("Android's accessibility tree changed while serializing its controls.");
    }
    throw new Error(`Android did not provide a UI hierarchy.${failure ? ` ${failure}.` : ""}`);
  }
  const parsed = parseAndroidUi(captured.xml);
  if (androidUiForegroundFromOutput(captured.foregroundAfter, user) !== component) {
    throw new AndroidUiStateChangedError("Android foreground changed while reading its UI.");
  }
  checkAbort(signal);
  const windowIds = [...captured.dump.matchAll(/^UI window: (\d+)\r?$/gm)];
  const windowId = windowIds.length === 1 ? Number(windowIds[0]?.[1]) : undefined;
  if (windowId !== undefined && !Number.isSafeInteger(windowId)) throw new Error("Android UI window identity is invalid.");
  const edenPages = [...captured.dump.matchAll(/^UI Eden setup page: ([012])( complete)?\r?$/gm)];
  const edenPage = edenPages.length === 1 ? edenPages[0] : undefined;
  return { ...parsed, user, component, ...(windowId === undefined ? {} : { windowId }),
    ...(edenPage ? { edenSetupPage: { index: Number(edenPage[1]), complete: !!edenPage[2] } } : {}) };
}

export async function assertAndroidUiSnapshot(
  device: DeviceTransport, user: number, snapshot: AndroidUiSnapshot, signal?: AbortSignal,
): Promise<void> {
  if (snapshot.user !== user) throw new Error("Android UI action targets another profile.");
  const current = await readAndroidUi(device, user, signal);
  if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
    throw new AndroidUiStateChangedError("Android UI changed before the action.");
  }
}

export async function tapAndroidUi(
  device: DeviceTransport, user: number, snapshot: AndroidUiSnapshot, node: AndroidUiNode, signal?: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  if (!snapshot.nodes.includes(node) || !node.enabled || !node.clickable
    || !snapshot.component.startsWith(`${node.packageName}/`)) {
    throw new Error("Android UI action is not an enabled control in the foreground app.");
  }
  const [left, top, right, bottom] = node.bounds;
  if (left < 0 || top < 0 || right <= left || bottom <= top) {
    // No input was sent. A fresh snapshot may observe the control after layout settles.
    throw new AndroidUiStateChangedError(`Android UI control is not visible: ${node.resourceId || node.className}`
      + ` bounds=[${left},${top}][${right},${bottom}], user=${snapshot.user}, foreground=${snapshot.component}.`);
  }
  await tapAndroidUiPoint(device, user, snapshot, node, [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)], signal);
}

export async function tapAndroidUiPoint(
  device: DeviceTransport, user: number, snapshot: AndroidUiSnapshot, node: AndroidUiNode,
  point: readonly [number, number], signal?: AbortSignal,
): Promise<void> {
  const [x, y] = point;
  const [left, top, right, bottom] = node.bounds;
  if (!snapshot.nodes.includes(node) || !node.enabled || !snapshot.component.startsWith(`${node.packageName}/`)
    || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x < left || x >= right || y < top || y >= bottom) {
    throw new Error("Android UI point is outside the reviewed foreground control.");
  }
  await assertAndroidUiSnapshot(device, user, snapshot, signal);
  checkAbort(signal);
  const output = await device.shell(shellCommand("input", "tap", String(x), String(y)));
  if (/Error:|Exception|Permission Denial/i.test(output)) throw new Error("Android UI action failed.");
  checkAbort(signal);
}

export async function pressAndroidUiKey(
  device: DeviceTransport, user: number, snapshot: AndroidUiSnapshot,
  key: "KEYCODE_TAB" | "KEYCODE_ENTER" | "KEYCODE_DPAD_UP" | "KEYCODE_DPAD_DOWN" | "KEYCODE_DPAD_LEFT" | "KEYCODE_DPAD_RIGHT" | "KEYCODE_BACK" | "KEYCODE_MENU", signal?: AbortSignal,
): Promise<void> {
  if (!["KEYCODE_TAB", "KEYCODE_ENTER", "KEYCODE_DPAD_UP", "KEYCODE_DPAD_DOWN", "KEYCODE_DPAD_LEFT", "KEYCODE_DPAD_RIGHT", "KEYCODE_BACK", "KEYCODE_MENU"].includes(key)) throw new Error("Unsupported Android UI key.");
  if (key === "KEYCODE_TAB") {
    // TAB only moves focus. Confirmation still verifies the full current UI.
    if (snapshot.user !== user || await androidUiForeground(device, user, signal) !== snapshot.component) {
      throw new Error("Android foreground changed before keyboard navigation.");
    }
  } else {
    await assertAndroidUiSnapshot(device, user, snapshot, signal);
  }
  checkAbort(signal);
  const output = await device.shell(shellCommand("input", "keyevent", key));
  if (/Error:|Exception|Permission Denial/i.test(output)) throw new Error("Android UI action failed.");
  checkAbort(signal);
}
