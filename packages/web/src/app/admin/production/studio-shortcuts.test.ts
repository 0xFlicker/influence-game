import {expect,test} from "bun:test";
import {Window} from "happy-dom";
import {
  allowsStudioShortcut,
  isStudioTextEntryTarget,
  matchStudioShortcut,
  studioLayerOpen,
  studioRedoChord,
  studioSaveChord,
  studioSelectAllChord,
  studioShortcutProps,
  studioUndoChord,
} from "./studio-shortcuts";

function key(key:string,patch:Partial<KeyboardEvent>={},altGraph=false) {
  return {key,shiftKey:false,metaKey:false,ctrlKey:false,altKey:false,repeat:false,isComposing:false,defaultPrevented:false,getModifierState:(modifier:string)=>modifier==="AltGraph" && altGraph,...patch};
}

test("Studio matching enforces idempotent X/I, Shift+I/O trim, browser chords, composition and character preference",()=>{
  expect(matchStudioShortcut(key("M"),true)?.id).toBe("mute");
  expect(matchStudioShortcut(key("?",{shiftKey:true}),true)?.id).toBe("help");
  expect(matchStudioShortcut(key("?"),true)?.id).toBe("help");
  // Idempotent Exclude (X) and Include (I)
  expect(matchStudioShortcut(key("x"),true)?.id).toBe("exclude");
  expect(matchStudioShortcut(key("X"),true)?.id).toBe("exclude");
  expect(matchStudioShortcut(key("i"),true)?.id).toBe("include");
  expect(matchStudioShortcut(key("I"),true)?.id).toBe("include");
  // Symmetric Shift+I / Shift+O for Mark In / Mark Out
  expect(matchStudioShortcut(key("I",{shiftKey:true}),true)?.id).toBe("markIn");
  expect(matchStudioShortcut(key("i",{shiftKey:true}),true)?.id).toBe("markIn");
  expect(matchStudioShortcut(key("O",{shiftKey:true}),true)?.id).toBe("markOut");
  expect(matchStudioShortcut(key("o",{shiftKey:true}),true)?.id).toBe("markOut");
  // Unshifted O and shifted X do not conflict
  expect(matchStudioShortcut(key("o"),true)).toBeUndefined();
  expect(matchStudioShortcut(key("X",{shiftKey:true}),true)).toBeUndefined();
  expect(matchStudioShortcut(key("q"),true)?.id).toBe("tasks");
  expect(matchStudioShortcut(key("{",{shiftKey:true}),true)?.id).toBe("previousChapter");
  expect(matchStudioShortcut(key("}",{shiftKey:true}),true)?.id).toBe("nextChapter");
  for (const character of ["m","f","1","2","/","t","r","e","?","[","]","i","x","q","{","}"]) {
    expect(matchStudioShortcut(key(character),false)).toBeUndefined();
  }
  expect(matchStudioShortcut(key("I",{shiftKey:true}),false)).toBeUndefined();
  expect(matchStudioShortcut(key("O",{shiftKey:true}),false)).toBeUndefined();
  expect(matchStudioShortcut(key(" "),false)?.id).toBe("play");
  expect(matchStudioShortcut(key("ArrowRight",{shiftKey:true}),false)?.id).toBe("nextSecond");
  for (const patch of [{metaKey:true},{ctrlKey:true},{altKey:true},{isComposing:true},{defaultPrevented:true}]) {
    expect(matchStudioShortcut(key("f",patch),true)).toBeUndefined();
    expect(matchStudioShortcut(key("i",patch),true)).toBeUndefined();
    expect(matchStudioShortcut(key("I",{shiftKey:true,...patch}),true)).toBeUndefined();
    expect(matchStudioShortcut(key("O",{shiftKey:true,...patch}),true)).toBeUndefined();
    expect(matchStudioShortcut(key("x",patch),true)).toBeUndefined();
  }
  expect(matchStudioShortcut(key("f",{shiftKey:true}),true)).toBeUndefined();
  expect(matchStudioShortcut(key("e",{},true),true)).toBeUndefined();
  expect(matchStudioShortcut(key("Escape"),true)).toBeUndefined();
});

test("only frame and second commands repeat; Save, Select All, Undo, and Redo chords match strictly",()=>{
  for (const name of ["ArrowLeft","ArrowRight"]) for (const shiftKey of [true,false]) expect(matchStudioShortcut(key(name,{repeat:true,shiftKey}),true)).toBeDefined();
  for (const name of [" ","m","f","1","2","/","t","r","e","?","[","]","i","x","q","{","}","Home","End"]) expect(matchStudioShortcut(key(name,{repeat:true}),true)).toBeUndefined();
  expect(matchStudioShortcut(key("I",{shiftKey:true,repeat:true}),true)).toBeUndefined();
  expect(matchStudioShortcut(key("O",{shiftKey:true,repeat:true}),true)).toBeUndefined();

  expect(studioSaveChord(key("Enter",{metaKey:true}),true)).toBe(true);
  expect(studioSaveChord(key("Enter",{ctrlKey:true}),false)).toBe(true);
  expect(studioSaveChord(key("Enter",{ctrlKey:true}),true)).toBe(false);
  expect(studioSaveChord(key("Enter",{metaKey:true}),false)).toBe(false);
  for (const patch of [{repeat:true},{isComposing:true},{altKey:true},{shiftKey:true},{metaKey:true},{defaultPrevented:true}]) expect(studioSaveChord(key("Enter",{ctrlKey:true,...patch}),false)).toBe(false);
  expect(studioSaveChord(key("Enter",{ctrlKey:true},true),false)).toBe(false);

  expect(studioSelectAllChord(key("a",{metaKey:true}))).toBe(true);
  expect(studioSelectAllChord(key("A",{ctrlKey:true}))).toBe(true);
  expect(studioSelectAllChord(key("a",{metaKey:true,shiftKey:true}))).toBe(false);
  expect(studioSelectAllChord(key("a",{metaKey:true,altKey:true}))).toBe(false);
  expect(studioSelectAllChord(key("a"))).toBe(false);

  expect(studioUndoChord(key("z",{metaKey:true}))).toBe(true);
  expect(studioUndoChord(key("Z",{ctrlKey:true}))).toBe(true);
  expect(studioUndoChord(key("z",{metaKey:true,shiftKey:true}))).toBe(false);
  expect(studioUndoChord(key("z",{metaKey:true,repeat:true}))).toBe(false);

  expect(studioRedoChord(key("z",{metaKey:true,shiftKey:true}))).toBe(true);
  expect(studioRedoChord(key("Z",{ctrlKey:true,shiftKey:true}))).toBe(true);
  expect(studioRedoChord(key("y",{ctrlKey:true}))).toBe(true);
  expect(studioRedoChord(key("y",{metaKey:true}))).toBe(false);
  expect(studioRedoChord(key("y",{ctrlKey:true,shiftKey:true}))).toBe(false);
  expect(studioRedoChord(key("z",{metaKey:true,shiftKey:true,repeat:true}))).toBe(false);
});

test("global shortcuts work on Studio buttons & timeline slider while text inputs, range sliders, disclosures, checkboxes and separators retain their keys",()=>{
  const dom = new Window();
  try {
    dom.document.body.innerHTML=`
      <div id="stage"></div>
      <button type="button"><span>Beat row</span></button>
      <button type="submit">Submit</button>
      <a href="/">Library</a>
      <details><summary>Metadata</summary></details>
      <div contenteditable="true"><b>Copy</b></div>
      <div contenteditable="false">Static</div>
      <div role="slider" id="timeline"><span>Playhead</span></div>
      <input type="checkbox" id="chk" />
      <input type="radio" id="rad" />
      <input type="range" id="rng" />
      <input type="text" id="txt" />
      <input type="number" id="num" />
    `;
    const stage=dom.document.getElementById("stage")! as unknown as Element;
    expect(allowsStudioShortcut(stage," ")).toBe(true);
    expect(allowsStudioShortcut(null," ")).toBe(true);

    // Non-submit Studio buttons yield Space to Play/Pause so clicking a beat row + Space always plays!
    const button=dom.document.querySelector('button[type="button"] span')! as unknown as Element;
    expect(allowsStudioShortcut(button," ")).toBe(true);
    expect(allowsStudioShortcut(button,"m")).toBe(true);
    expect(allowsStudioShortcut(button,"x")).toBe(true);
    expect(allowsStudioShortcut(button,"i")).toBe(true);
    expect(allowsStudioShortcut(button,"ArrowRight")).toBe(true);
    expect(isStudioTextEntryTarget(button)).toBe(false);

    // Submit buttons, links, summaries, checkboxes, and radios retain native Space
    expect(allowsStudioShortcut(dom.document.querySelector('button[type="submit"]')! as unknown as Element," ")).toBe(false);
    expect(allowsStudioShortcut(dom.document.querySelector("a")! as unknown as Element," ")).toBe(false);
    expect(allowsStudioShortcut(dom.document.querySelector("summary")! as unknown as Element," ")).toBe(false);
    const chk = dom.document.getElementById("chk")! as unknown as Element;
    expect(allowsStudioShortcut(chk," ")).toBe(false);
    expect(allowsStudioShortcut(chk,"x")).toBe(true);
    expect(allowsStudioShortcut(chk,"ArrowRight")).toBe(true);
    expect(isStudioTextEntryTarget(chk)).toBe(false);
    const rad = dom.document.getElementById("rad")! as unknown as Element;
    expect(allowsStudioShortcut(rad," ")).toBe(false);
    expect(isStudioTextEntryTarget(rad)).toBe(false);

    // Timeline role="slider" allows global shortcuts (no conflict with native input[type="range"])
    const slider = dom.document.getElementById("timeline")!.firstElementChild! as unknown as Element;
    expect(allowsStudioShortcut(slider," ")).toBe(true);
    expect(allowsStudioShortcut(slider,"ArrowRight")).toBe(true);
    expect(allowsStudioShortcut(slider,"x")).toBe(true);

    // Native range, text, number inputs, textarea, select, and contenteditable block Studio shortcuts
    for (const id of ["rng","txt","num"]) {
      const node = dom.document.getElementById(id)! as unknown as Element;
      expect(isStudioTextEntryTarget(node)).toBe(true);
      for (const name of [" ","ArrowLeft","Home","e","x","i"]) expect(allowsStudioShortcut(node,name)).toBe(false);
    }
    for (const tag of ["textarea","select"]) {
      const node=dom.document.createElement(tag);
      expect(isStudioTextEntryTarget(node as unknown as Element)).toBe(true);
      for (const name of [" ","ArrowLeft","Home","e"]) expect(allowsStudioShortcut(node as unknown as Element,name)).toBe(false);
    }
    expect(allowsStudioShortcut(dom.document.querySelector("b")! as unknown as Element,"e")).toBe(false);
    expect(allowsStudioShortcut(dom.document.querySelector('[contenteditable="false"]')! as unknown as Element,"e")).toBe(true);

    for (const role of ["textbox","searchbox","spinbutton","combobox","listbox","separator","menu","menubar","tree","grid"]) {
      const node=dom.document.createElement("div"); node.setAttribute("role",role); node.innerHTML="<span>Child</span>";
      expect(allowsStudioShortcut(node.firstElementChild! as unknown as Element,"ArrowRight")).toBe(false);
      expect(allowsStudioShortcut(node.firstElementChild! as unknown as Element,"f")).toBe(false);
    }
  } finally {dom.close();}
});

test("visible modal and menu layers suspend workspace commands; hints respect disabling",()=>{
  const dom=new Window();
  try {
    const document=dom.document as unknown as Document;
    expect(studioLayerOpen(document)).toBe(false);
    for (const markup of ['<dialog open></dialog>','<div role="dialog" aria-modal="true"></div>','<div role="listbox"></div>','<div role="menu"></div>']) {
      dom.document.body.innerHTML=markup;
      Object.defineProperty(dom.document.body.firstElementChild!,"getClientRects",{configurable:true,value:()=>[]});
      expect(studioLayerOpen(document)).toBe(false);
      Object.defineProperty(dom.document.body.firstElementChild!,"getClientRects",{value:()=>[{}]});
      expect(studioLayerOpen(document)).toBe(true);
    }
    expect(studioShortcutProps("mute",false)["aria-keyshortcuts"]).toBeUndefined();
    expect(studioShortcutProps("mute",false).title).not.toContain("(M)");
    expect(studioShortcutProps("mute",true)["aria-keyshortcuts"]).toBe("m");
    expect(studioShortcutProps("nextFrame",false)["aria-keyshortcuts"]).toBe("ArrowRight");
    expect(studioShortcutProps("exclude",true)).toEqual({title:"Exclude beat(s) from cut (X)","aria-keyshortcuts":"x"});
    expect(studioShortcutProps("include",true)).toEqual({title:"Include beat(s) in cut (I)","aria-keyshortcuts":"i"});
    expect(studioShortcutProps("markIn",true)).toEqual({title:"Mark In point (Shift + I)","aria-keyshortcuts":"Shift+I"});
    expect(studioShortcutProps("markOut",true)).toEqual({title:"Mark Out point (Shift + O)","aria-keyshortcuts":"Shift+O"});
  } finally {dom.close();}
});
