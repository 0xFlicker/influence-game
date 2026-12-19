import styles from "./workspace.module.css";
import {STUDIO_SHORTCUTS} from "./studio-shortcuts";

/** The dispatcher and visible controls use these same finite bindings. */
export function StudioShortcutHints({characters,onCharactersChange}: {characters:boolean; onCharactersChange:(enabled:boolean)=>void}) {
  const mac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
  const mod = mac ? "⌘" : "Ctrl";
  return <><p className={styles.dialogIntro}>Works anywhere in Studio outside text inputs, dropdowns, range sliders, and dialogs. Typing, checkboxes, menus, and dialogs keep their normal keys.</p>
    <label className={styles.check}><input type="checkbox" aria-label="Enable letter and symbol shortcuts" checked={characters} onChange={event=>onCharactersChange(event.target.checked)} />Enable letter and symbol shortcuts</label>
    {!characters && <p className={styles.dialogIntro}>Letter, digit and symbol shortcuts are off. Space, arrows, undo/redo, select-all, native controls, and metadata Save still work.</p>}
    {(["Playback","Navigation","Editing","Panels"] as const).map(group=><section key={group} className={styles.shortcutGroup}><h3>{group}</h3><dl className={styles.shortcutHints}>
      {STUDIO_SHORTCUTS.filter(binding=>binding.group===group).map(binding=><div key={binding.id} data-disabled={binding.character && !characters}><dt>{binding.label}</dt><dd><kbd>{binding.hint}</kbd></dd></div>)}
      {group === "Editing" && <>
        <div><dt>Select all visible beats</dt><dd><kbd>{mod} + A</kbd></dd></div>
        <div><dt>Clear beat selection</dt><dd><kbd>Esc</kbd></dd></div>
        <div><dt>Undo last Studio edit</dt><dd><kbd>{mod} + Z</kbd></dd></div>
        <div><dt>Redo Studio edit</dt><dd><kbd>{mac ? "⌘ + Shift + Z" : "Ctrl + Shift + Z / Ctrl + Y"}</kbd></dd></div>
        <div><dt>Save changed metadata in Properties</dt><dd><kbd>{mod} + Enter</kbd></dd></div>
      </>}
    </dl></section>)}
    <section className={styles.shortcutGroup}><h3>Focused controls</h3><dl className={styles.shortcutHints}>
      <div><dt>Step on the timeline</dt><dd><kbd>↑ / ↓</kbd></dd></div>
      <div><dt>Resize a focused desktop divider</dt><dd><kbd>← / →</kbd></dd></div>
      <div><dt>Activate a focused button or link</dt><dd><kbd>Enter</kbd></dd></div>
      <div><dt>Toggle a focused checkbox or disclosure</dt><dd><kbd>Space</kbd></dd></div>
      <div><dt>Close the current menu or dialog</dt><dd><kbd>Esc</kbd></dd></div>
    </dl></section>
    <p className={styles.dialogIntro}>X excludes and I includes idempotently — applying to all selected beats when multi-select is active. Shift+I / Shift+O mark the In/Out trim range. Wheel zooms around the playhead; Shift+wheel pans and disables Auto-scroll.</p>
  </>;
}
