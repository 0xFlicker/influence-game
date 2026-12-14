/** Finite Studio commands. Matching, control hints and Help share this list. */
export const STUDIO_SHORTCUTS = [
  {id:"play", key:" ", hint:"Space", aria:"Space", label:"Play / pause", group:"Playback", character:false, repeat:false, shift:false},
  {id:"previousFrame", key:"ArrowLeft", hint:"←", aria:"ArrowLeft", label:"Previous frame", group:"Playback", character:false, repeat:true, shift:false},
  {id:"nextFrame", key:"ArrowRight", hint:"→", aria:"ArrowRight", label:"Next frame", group:"Playback", character:false, repeat:true, shift:false},
  {id:"previousSecond", key:"ArrowLeft", hint:"Shift + ←", aria:"Shift+ArrowLeft", label:"Back one second", group:"Playback", character:false, repeat:true, shift:true},
  {id:"nextSecond", key:"ArrowRight", hint:"Shift + →", aria:"Shift+ArrowRight", label:"Forward one second", group:"Playback", character:false, repeat:true, shift:true},
  {id:"start", key:"Home", hint:"Home", aria:"Home", label:"Timeline beginning", group:"Playback", character:false, repeat:false, shift:false},
  {id:"end", key:"End", hint:"End", aria:"End", label:"Timeline end", group:"Playback", character:false, repeat:false, shift:false},
  {id:"mute", key:"m", hint:"M", aria:"m", label:"Mute / unmute monitor", group:"Playback", character:true, repeat:false, shift:false},
  {id:"fullscreen", key:"f", hint:"F", aria:"f", label:"Studio fullscreen", group:"Playback", character:true, repeat:false, shift:false},
  {id:"previousMoment", key:"[", hint:"[", aria:"[", label:"Previous playable beat", group:"Navigation", character:true, repeat:false, shift:false},
  {id:"nextMoment", key:"]", hint:"]", aria:"]", label:"Next playable beat", group:"Navigation", character:true, repeat:false, shift:false},
  {id:"previousChapter", key:"{", hint:"Shift + [", aria:"Shift+[", label:"Previous chapter", group:"Navigation", character:true, repeat:false, shift:null},
  {id:"nextChapter", key:"}", hint:"Shift + ]", aria:"Shift+]", label:"Next chapter", group:"Navigation", character:true, repeat:false, shift:null},
  {id:"source", key:"1", hint:"1", aria:"1", label:"Source", group:"Navigation", character:true, repeat:false, shift:false},
  {id:"cut", key:"2", hint:"2", aria:"2", label:"My Cut", group:"Navigation", character:true, repeat:false, shift:false},
  {id:"search", key:"/", hint:"/", aria:"/", label:"Find a beat", group:"Navigation", character:true, repeat:false, shift:false},
  {id:"exclude", key:"x", hint:"X", aria:"x", label:"Exclude beat(s) from cut", group:"Editing", character:true, repeat:false, shift:false},
  {id:"include", key:"i", hint:"I", aria:"i", label:"Include beat(s) in cut", group:"Editing", character:true, repeat:false, shift:false},
  {id:"markIn", key:"i", hint:"Shift + I", aria:"Shift+I", label:"Mark In point", group:"Editing", character:true, repeat:false, shift:true},
  {id:"markOut", key:"o", hint:"Shift + O", aria:"Shift+O", label:"Mark Out point", group:"Editing", character:true, repeat:false, shift:true},
  {id:"tags", key:"t", hint:"T", aria:"t", label:"Edit this beat’s metadata", group:"Editing", character:true, repeat:false, shift:false},
  {id:"follow", key:"r", hint:"R", aria:"r", label:"Follow current beat in Inspector", group:"Editing", character:true, repeat:false, shift:false},
  {id:"tasks", key:"q", hint:"Q", aria:"q", label:"Toggle Task Queue drawer", group:"Panels", character:true, repeat:false, shift:false},
  {id:"export", key:"e", hint:"E", aria:"e", label:"Open Export", group:"Panels", character:true, repeat:false, shift:false},
  {id:"help", key:"?", hint:"?", aria:"?", label:"Keyboard shortcuts", group:"Panels", character:true, repeat:false, shift:null},
] as const;

export type StudioCommand = typeof STUDIO_SHORTCUTS[number]["id"];
export type PreviewCommand = Extract<
  StudioCommand,
  | "play"
  | "previousFrame"
  | "nextFrame"
  | "previousSecond"
  | "nextSecond"
  | "start"
  | "end"
  | "mute"
  | "fullscreen"
  | "previousMoment"
  | "nextMoment"
  | "previousChapter"
  | "nextChapter"
  | "markIn"
  | "markOut"
>;
type KeyEvent = Pick<KeyboardEvent,"key"|"shiftKey"|"metaKey"|"ctrlKey"|"altKey"|"repeat"|"isComposing"|"defaultPrevented"|"getModifierState">;

/** True text-entry, dropdown, range-slider, and keyboard-owned container controls. */
const STUDIO_TEXT_ENTRY_SELECTOR = [
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])',
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="spinbutton"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="tree"]',
  '[role="grid"]',
  "[data-studio-shortcuts-suspended]",
].join(",");

/** Controls that retain Space natively (disclosures, links, checkboxes, radios, switches, submits). */
const STUDIO_NATIVE_SPACE_SELECTOR = [
  "summary",
  "a[href]",
  'input[type="checkbox"]',
  'input[type="radio"]',
  'button[type="submit"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
].join(",");

export function matchStudioShortcut(event: KeyEvent, characters: boolean, key = event.key) {
  if (event.defaultPrevented || event.isComposing || event.getModifierState("AltGraph") || event.metaKey || event.ctrlKey || event.altKey) return;
  const normalized = key.length === 1 ? key.toLowerCase() : key;
  return STUDIO_SHORTCUTS.find(binding => binding.key === normalized
    && (!binding.character || characters) && (!event.repeat || binding.repeat) && (binding.shift === null || binding.shift === event.shiftKey));
}

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  return "closest" in target && typeof (target as Element).closest === "function"
    ? (target as Element)
    : null;
}

/** True when focus is inside a text-entry, dropdown, range slider, or suspended control. */
export function isStudioTextEntryTarget(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) return false;
  return Boolean(element.closest(STUDIO_TEXT_ENTRY_SELECTOR));
}

/**
 * Global Studio shortcuts work anywhere outside true text-entry, dropdown, range-slider,
 * separator, and modal controls. Pointer/toolbar buttons yield Space to Play/Pause while
 * keeping Enter for button activation and keeping Space native on checkboxes/disclosures/links.
 */
export function allowsStudioShortcut(target: EventTarget | null, key: string) {
  const element = asElement(target);
  if (!element) return true;
  if (element.closest(`${STUDIO_TEXT_ENTRY_SELECTOR},[role="separator"]`)) return false;
  return key !== " " || !element.closest(STUDIO_NATIVE_SPACE_SELECTOR);
}

export function studioLayerOpen(document: Document) {
  return Array.from(document.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"],[role="listbox"],[role="menu"]')).some(node => node.getClientRects().length > 0);
}

export function studioSaveChord(event: KeyEvent, mac: boolean) {
  return !event.defaultPrevented && !event.isComposing && !event.getModifierState("AltGraph") && !event.repeat && !event.altKey && !event.shiftKey
    && event.key === "Enter" && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
}

export function studioSelectAllChord(event: KeyEvent) {
  return !event.defaultPrevented && !event.isComposing && !event.getModifierState("AltGraph") && !event.repeat
    && !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a";
}

export function studioUndoChord(event: KeyEvent) {
  return !event.defaultPrevented && !event.isComposing && !event.getModifierState("AltGraph") && !event.repeat
    && !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z";
}

export function studioRedoChord(event: KeyEvent) {
  if (event.defaultPrevented || event.isComposing || event.getModifierState("AltGraph") || event.repeat || event.altKey) {
    return false;
  }
  const lower = event.key.toLowerCase();
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && lower === "z") return true;
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && lower === "y") return true;
  return false;
}

export function studioShortcutProps(command: StudioCommand, characters: boolean) {
  const binding = STUDIO_SHORTCUTS.find(item => item.id === command)!;
  const enabled = !binding.character || characters;
  return {title: `${binding.label}${enabled ? ` (${binding.hint})` : ""}`, "aria-keyshortcuts": enabled ? binding.aria : undefined};
}
