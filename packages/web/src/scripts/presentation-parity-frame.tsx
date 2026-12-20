/** Browser entry for the opt-in, provider-free viewer/export render comparison. */
import {useLayoutEffect, useMemo, useState} from "react";
import {Artifact, Composition, registerRoot, getInputProps, useCurrentFrame, delayRender, continueRender, cancelRender, staticFile} from "remotion";
import {ReplayFrame} from "../remotion/house-replay/frame";
import {cueIndexAt, type ReplayManifest} from "../lib/replay-export/manifest";
import type {ExportCue} from "../lib/replay-export/cues";
import {sampleTiming} from "../lib/replay-export/timing";
import {SceneThinkingProvider} from "../components/watch/watch-thinking";
import {VisualPresentationFrame} from "../app/games/[slug]/components/visual-presentation";
import {previousPortraitRoomSpeaker} from "../app/games/[slug]/components/visual-watch-model";
import {WerewolfWatchStage} from "../components/games/werewolf/werewolf-watch-stage";
import {WerewolfOpeningFrame} from "../components/games/werewolf/werewolf-opening-frame";
import {werewolfWatchPolicy} from "../components/games/werewolf/werewolf-watch-model";
import {PresentationDirector} from "../components/watch/watch-director";
import {ActiveFormatOverlay} from "../app/games/[slug]/components/active-format-label";
import {ProductionPreview} from "../app/admin/production/production-preview";
import {PortraitRoom} from "../app/games/[slug]/components/portrait-room";
import {werewolfPortraitRoom, werewolfBackdrop} from "../components/games/werewolf/werewolf-room-presentation";

export type ParityProps = {manifest:ReplayManifest; reference:ExportCue; references?:ExportCue[]; controlsInset?:number; prepare?:boolean; studioScale?:number};

function FormatAudit({expectedFormat, expectedPaged, expectedItemPlayers, controlsInset=0, expectedCircular=false}: {expectedFormat?:string; expectedPaged:boolean; expectedItemPlayers?:string[];controlsInset?:number;expectedCircular?:boolean}) {
  const frame = useCurrentFrame();
  const [handle] = useState(() => delayRender("Format context geometry"));
  const [result,setResult] = useState<string|null>(null);
  useLayoutEffect(() => {
    void (async () => {
      await document.fonts.ready;
      // Let stage geometry and its measured text children commit before auditing
      // the DOM. A fresh frame must not report its initial zero-width layout.
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      // Pagination is measured after mount; wait for that state before auditing.
      for (let attempt = 0; attempt < 30; attempt++) {
        const pending = Array.from(document.querySelectorAll<HTMLElement>("[data-format-rules] [data-speech-page-copy], [data-speech-bubble] [data-speech-page-copy], [data-in-scene-thinking] [data-speech-page-copy]"))
          .some(page => page.getBoundingClientRect().width === 0 || page.getBoundingClientRect().bottom > page.parentElement!.getBoundingClientRect().bottom + 1);
        const stage = document.querySelector<HTMLElement>("[data-influence-stage]");
        const roomPending = !!stage && stage.clientWidth < 600 && document.querySelectorAll("[data-room-player]").length > 4
          && !document.querySelector("[data-paginated-portrait-room], [data-composed-room]");
        const missing = expectedFormat && !document.querySelector("[data-active-format-overlay]") || expectedPaged && !document.querySelector("[data-paginated-portrait-room], [data-composed-room]");
        if (!pending && !roomPending && !missing) break;
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      }
      if(expectedCircular) {
        if(document.querySelector("[data-paginated-portrait-room], [data-composed-room]"))throw new Error("Portrait-only Lobby was replaced with compact staging");
        if(document.querySelectorAll("[data-thinking-camera] [data-room-player]").length!==12)throw new Error("Portrait-only Lobby lost its twelve-player ring");
      }
      const pill = document.querySelector<HTMLElement>("[data-active-format-overlay]");
      const label = document.querySelector<HTMLElement>("[data-room-context-label]");
      const walkthrough = document.querySelector<HTMLElement>("[data-format-walkthrough]");
      const announcement = document.querySelector<HTMLElement>("[data-format-announcement]");
      if (walkthrough || announcement) {
        const stage = document.querySelector<HTMLElement>("[data-influence-stage]")!.getBoundingClientRect();
        for (const text of (walkthrough ?? announcement)!.querySelectorAll<HTMLElement>("h2, p, li, li strong, li span")) {
          if (text.closest('[aria-hidden="true"]') || !text.getClientRects().length) continue;
          const rect = text.getBoundingClientRect();
          if (rect.left < stage.left-1 || rect.right > stage.right+1 || rect.top < stage.top-1 || rect.bottom > stage.bottom+1
            || text.tagName !== "LI" && text.clientWidth > 0 && text.scrollWidth > text.clientWidth+1)
            throw new Error(`Format text leaves the picture: ${text.textContent} ${JSON.stringify({rect,stage})}`);
        }
        if (walkthrough) {
          for (const status of walkthrough.querySelectorAll("li > span")) {
            const copy = status.textContent ?? "";
            if (copy.replace("\u00ad", "") !== "Vulnerable") continue;
            const {hyphens, overflowWrap, lineHeight} = getComputedStyle(status);
            if (copy !== "Vulner\u00adable" || hyphens !== "manual" || overflowWrap !== "normal"
              || status.getBoundingClientRect().height > 2 * parseFloat(lineHeight) + 1)
              throw new Error("Vulnerable status must fit or wrap at its hyphenation point");
          }
          const header = walkthrough.querySelector("header")!.getBoundingClientRect();
          const board = walkthrough.querySelector("[data-walkthrough-picture]")!.getBoundingClientRect();
          const note = walkthrough.querySelector("[data-walkthrough-note]")!;
          if (board.top < header.bottom-1 || note.textContent && board.bottom > note.getBoundingClientRect().top+1)
            throw new Error(`Walkthrough board overlaps its labels: ${note.textContent} (header bottom ${header.bottom}, board ${board.top}–${board.bottom}, note top ${note.getBoundingClientRect().top})`);
        }
      }
      for (const node of document.querySelectorAll<HTMLElement>("[data-influence-stage], [data-influence-stage] *, [data-werewolf-stage], [data-werewolf-stage] *")) {
        const style=getComputedStyle(node);
        if ([style.overflowX,style.overflowY].some(value=>value === "auto" || value === "scroll")) throw new Error("Scrollable player content");
      }
      if (expectedFormat && !pill) throw new Error(`Missing active format: ${expectedFormat}`);
      if (expectedPaged && !document.querySelector("[data-paginated-portrait-room], [data-composed-room]")) throw new Error("Missing paginated cast");
      if (pill) {
        if (getComputedStyle(pill).position !== "absolute") throw new Error("Format context changes scene geometry");
        const box = pill.getBoundingClientRect();
        if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) throw new Error("Format pill is outside the picture");
        if (label) {
          const room = label.getBoundingClientRect();
          if (box.left < room.right && box.right > room.left && box.top < room.bottom && box.bottom > room.top) throw new Error("Format pill covers the room label");
        }
      }
      for (const label of document.querySelectorAll<HTMLElement>("[data-room-player] p, [data-speech-bubble] > p")) {
        if (label.closest<HTMLElement>("[data-speech-bubble]") && Number(getComputedStyle(label.closest<HTMLElement>("[data-speech-bubble]")!).opacity) <= .1) continue;
        for (const text of [label,...label.querySelectorAll<HTMLElement>("span")]) {
          if (text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1) throw new Error(`Required player label is clipped: ${text.textContent}`);
        }
      }
      const names = Array.from(document.querySelectorAll<HTMLElement>("[data-room-player] > p"));
      if (!expectedCircular && (names.length > 5 || document.querySelector("[data-paginated-portrait-room]"))) {
        const stage = document.querySelector<HTMLElement>("[data-influence-stage], [data-werewolf-stage]")!.getBoundingClientRect();
        const overlaps = (a:DOMRect,b:DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const speech = document.querySelector<HTMLElement>("[data-speech-bubble]");
        if (label && speech && Number(getComputedStyle(speech).opacity) > .1 && overlaps(label.getBoundingClientRect(),speech.getBoundingClientRect()))
          throw new Error("Room label overlaps speech");
        for (const [index,name] of names.entries()) {
          const rect = name.getBoundingClientRect();
          if (rect.left < stage.left - 1 || rect.right > stage.right + 1 || rect.top < stage.top - 1 || rect.bottom > stage.bottom + 1)
            throw new Error(`Cast name is outside the picture: ${name.textContent} ${JSON.stringify({rect,stage,paginated:!!document.querySelector("[data-paginated-portrait-room]")})}`);
          if (speech && Number(getComputedStyle(speech).opacity) > .1 && overlaps(rect,speech.getBoundingClientRect()))
            throw new Error(`Cast name overlaps speech: ${name.textContent}`);
          if ((label && overlaps(rect,label.getBoundingClientRect())) || (pill && overlaps(rect,pill.getBoundingClientRect())))
            throw new Error(`Cast name overlaps room or format context: ${name.textContent}`);
          if (names.slice(index + 1).some(other => overlaps(rect,other.getBoundingClientRect())))
            throw new Error(`Cast names overlap: ${name.textContent}`);
        }
      }
      for (const page of document.querySelectorAll<HTMLElement>("[data-format-rules] [data-speech-page-copy], [data-paginated-portrait-room] [data-speech-page-copy], [data-speech-bubble] [data-speech-page-copy]")) {
        if (page.closest<HTMLElement>("[data-speech-bubble]") && Number(getComputedStyle(page.closest<HTMLElement>("[data-speech-bubble]")!).opacity) <= .1) continue;
        const rect=page.getBoundingClientRect(), container=page.parentElement!.getBoundingClientRect();
        if (rect.left < container.left - 1 || rect.right > container.right + 1 || rect.bottom > container.bottom + 1 || parseFloat(getComputedStyle(page).fontSize) < 14)
          throw new Error(`Format rules page does not fit at readable size: ${JSON.stringify({rect,container,font:getComputedStyle(page).fontSize,text:page.textContent})}`);
      }
      for (const name of document.querySelectorAll<HTMLElement>("[data-speaker-name]")) {
        const box = name.getBoundingClientRect();
        if (box.width > 0 && (name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > (name.hasAttribute("data-wrapped-speaker") ? name.clientHeight + 1 : 21))) throw new Error("Item speaker name does not fit its reserved header");
      }
      const activeRoot: ParentNode = document.querySelector<HTMLElement>("[data-stage-dissolve-incoming]") ?? document;
      const hunter = activeRoot.querySelector<HTMLElement>('[data-night-role="snipe"], [data-night-elimination]');
      if (hunter) {
        const bounds = hunter.getBoundingClientRect();
        for (const label of hunter.querySelectorAll<HTMLElement>("h2, figcaption")) {
          const rect = label.getBoundingClientRect();
          if(rect.bottom > bounds.bottom+1 || rect.right > bounds.right+1 || rect.left < bounds.left-1) throw new Error(`Hunter label leaves the player picture: ${JSON.stringify({text:label.textContent,rect,bounds})}`);
        }
        for(const portrait of hunter.querySelectorAll("img")) if(portrait.getBoundingClientRect().height < 24) throw new Error("Hunter portrait has no readable space");
      }
      const room = activeRoot.querySelector<HTMLElement>("[data-paginated-portrait-room]");
      const winner = activeRoot.querySelector<HTMLElement>("[data-winner-scene]");
      const winnerRecapPage = winner?.closest("[data-house-result]")?.querySelector<HTMLElement>("[data-house-message] [data-speech-page-copy]");
      const winnerHeadings = Array.from(winner?.querySelectorAll("[data-winner-page] h3, [data-visible=true] h3") ?? []);
      const winnerGallery = winner?.querySelector<HTMLElement>("[data-visible]");
      const winnerHero = winner?.querySelector("[data-winner-hero]")?.getBoundingClientRect();
      const winnerStandings = winner?.querySelector("[data-winner-standings]")?.getBoundingClientRect();
      const winnerRoster = winner?.querySelector("[data-visible=true] [data-winner-roster]");
      if (winner) {
        const bounds = winner.getBoundingClientRect();
        for (const element of [winner, ...winner.querySelectorAll<HTMLElement>("*")]) {
          const style = getComputedStyle(element);
          if (["auto", "scroll"].includes(style.overflowX) || ["auto", "scroll"].includes(style.overflowY)) throw new Error("Winner scene contains a scrollable element");
        }
        for (const label of [...winner.querySelectorAll<HTMLElement>("[data-winner-player] p, [data-winner-votes], h2"), ...winnerHeadings]) {
          const rect = label.getBoundingClientRect();
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 || label.scrollHeight > label.clientHeight + 4 || parseFloat(getComputedStyle(label).fontSize) < 12)
            throw new Error(`Winner label does not fit: ${label.textContent} ${JSON.stringify({rect,bounds})}`);
        }
        for (const image of winner.querySelectorAll<HTMLElement>("[data-winner-player] img")) {
          const rect = image.getBoundingClientRect();
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)
            throw new Error(`Winner portrait does not fit: ${JSON.stringify({rect,bounds})}`);
        }
        const winnerImage = winner.querySelector<HTMLElement>("[data-winner-image]");
        if (!winnerImage || winnerImage.getBoundingClientRect().height < 24) throw new Error("Winner artwork has no readable space");
        if (winnerRecapPage && winnerRecapPage.getBoundingClientRect().bottom > winnerRecapPage.closest("[data-house-message]")!.getBoundingClientRect().bottom + 1)
          throw new Error("Winner recap text leaves its reading area");
      }
      const hunt = document.querySelector<HTMLElement>("[data-night-hunt]");
      if (hunt) {
        const bounds = hunt.getBoundingClientRect();
        const scene = hunt.querySelector<HTMLElement>("[data-hunt-scene]");
        if (scene && scene.getBoundingClientRect().height < 24) throw new Error("Hunt image has no visible space");
        const save = hunt.querySelector<HTMLElement>("[data-doctor-save]");
        if (save && save.getBoundingClientRect().bottom > bounds.bottom + 1) throw new Error("Doctor save card leaves its scene");
      }
      const namePage = room?.querySelector<HTMLElement>("[data-room-context-label] [data-speech-page]");
      const speechBox = room?.querySelector<HTMLElement>("[data-speech-bubble], [data-in-scene-thinking]") ?? document.querySelector<HTMLElement>("[data-speech-bubble], [data-in-scene-thinking]");
      const speechPage = speechBox && Number(getComputedStyle(speechBox).opacity) > .1 ? speechBox.querySelector<HTMLElement>("[data-speech-page]") : null;
      const formalLabel = speechBox?.querySelector<HTMLElement>("[data-formal-speech-label]");
      if (formalLabel && speechBox) {
        const box = speechBox.getBoundingClientRect(), label = formalLabel.getBoundingClientRect(), copy = speechPage?.getBoundingClientRect();
        if (label.left < box.left || label.right > box.right + 1 || label.top < box.top || label.bottom > box.bottom + 1
          || copy && (copy.top < label.bottom || copy.bottom > box.bottom + 1) || formalLabel.scrollWidth > formalLabel.clientWidth + 1)
          throw new Error(`Formal speech label or copy does not fit at frame ${frame}`);
        if (Number(getComputedStyle(speechBox).opacity) > .1 && getComputedStyle(speechBox).borderTopWidth !== "2px")
          throw new Error(`Speech bubble outline must stay 2px at frame ${frame}: ${getComputedStyle(speechBox).borderTopWidth}`);
        for (const item of [speechBox, ...speechBox.querySelectorAll<HTMLElement>("*")]) {
          const style = getComputedStyle(item);
          if (["auto", "scroll"].includes(style.overflowX) || ["auto", "scroll"].includes(style.overflowY))
            throw new Error("Formal speech contains scrollable content");
        }
      }
      const transformation = document.querySelector<HTMLElement>("[data-wolf-transformation]");
      if (transformation) {
        const bounds = transformation.getBoundingClientRect();
        for (const caption of transformation.querySelectorAll("figcaption")) {
          const box = caption.getBoundingClientRect();
          if (box.bottom > bounds.bottom + 1 || box.left < bounds.left - 1 || box.right > bounds.right + 1)
            throw new Error("Wolf transformation name leaves the picture");
        }
        for (const portrait of transformation.querySelectorAll("figure img")) {
          if (portrait.getBoundingClientRect().height < 48) throw new Error("Wolf transformation portrait has too little space");
        }
      }
      const itemPlayers=Array.from(activeRoot.querySelectorAll<HTMLElement>("[data-composed-item-player]")).map(node=>node.dataset.composedItemPlayer!);
      const panoramicRoom=activeRoot.querySelector<HTMLElement>('[data-panoramic-room="true"]');
      if(expectedItemPlayers) {
        const expectedVisible = panoramicRoom
          ? expectedItemPlayers.filter(id => {
              const node = panoramicRoom.querySelector<HTMLElement>(`[data-room-player="${id}"]`);
              if (!node) return false;
              const r = node.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              return cx >= 0 && cx <= window.innerWidth;
            })
          : expectedItemPlayers;
        if(JSON.stringify([...itemPlayers].sort()) !== JSON.stringify([...expectedVisible].sort()))throw new Error(`Audience-safe item badges differ: ${JSON.stringify({itemPlayers,expectedItemPlayers:expectedVisible})}`);
      }
      for(const item of activeRoot.querySelectorAll<HTMLElement>("[data-composed-item-player]")) {
        const rect=item.getBoundingClientRect();
        if(rect.left < 0 || rect.top < 0 || rect.right > window.innerWidth+1 || rect.bottom > window.innerHeight+1)throw new Error("Held-item badge leaves the player picture");
      }
      if(panoramicRoom && !activeRoot.querySelector("[data-thinking-shot]")) {
        const stage=panoramicRoom.getBoundingClientRect(), bubble=panoramicRoom.querySelector<HTMLElement>("[data-speech-bubble]");
        const backdrop=panoramicRoom.querySelector<HTMLElement>("[data-room-backdrop]");
        if(!backdrop || backdrop.getBoundingClientRect().bottom < stage.bottom - 1)
          throw new Error(`Panoramic room backdrop leaves a black bar: ${JSON.stringify({stage, backdrop:backdrop?.getBoundingClientRect()})}`);
        const speaker=panoramicRoom.querySelector<HTMLImageElement>('[data-room-player][data-active-speaker="true"]');
        if(speaker) {
          const rect=speaker.getBoundingClientRect();
          const minRealisticHeight=(stage.height-controlsInset)*.42;
          if(rect.height < minRealisticHeight)
            throw new Error(`Panoramic speaker is too small relative to the room: ${speaker.alt} (${rect.height}px < ${minRealisticHeight}px)`);
          if(rect.bottom>stage.bottom-controlsInset+1)
            throw new Error(`Active panoramic speaker overlaps transport inset: ${speaker.alt} ${JSON.stringify({rect,stage,controlsInset})}`);
          const headX=Number(speaker.dataset.headX ?? .4),headY=Number(speaker.dataset.headY ?? .04),headWidth=Number(speaker.dataset.headWidth ?? .2),headHeight=Number(speaker.dataset.headHeight ?? .16);
          const head={left:rect.left+rect.width*headX,right:rect.left+rect.width*(headX+headWidth),top:rect.top+rect.height*headY,bottom:rect.top+rect.height*(headY+headHeight)};
          const caption=bubble?.getBoundingClientRect();
          if(bubble && Number(getComputedStyle(bubble).opacity)>.1) {
            // Once the 450ms camera pan has settled and speech is shown, the speaker must be fully inside the viewport.
            if(rect.left<stage.left-1 || rect.top<stage.top-1 || rect.right>stage.right+1)
              throw new Error(`Active panoramic speaker leaves the visible stage: ${speaker.alt} ${JSON.stringify({rect,stage,controlsInset})}`);
            if(caption && head.left<caption.right && head.right>caption.left && head.top<caption.bottom && head.bottom>caption.top)
              throw new Error(`Panoramic speech bubble obscures speaker head: ${speaker.alt}`);
            const caret=panoramicRoom.querySelector<HTMLElement>("[data-speech-caret]")?.getBoundingClientRect();
            if(!caret || caret.right<head.left-24 || caret.left>head.right+24 || caret.bottom<head.top-24 || caret.top>head.bottom+24)
              throw new Error(`Panoramic speech caret misses speaker head: ${speaker.alt}`);
          }
        }
      }
      const fitted=activeRoot.querySelector<HTMLElement>('[data-fit-cast="true"]:not([data-thinking-shot])');
      if(fitted) {
        const stage=fitted.getBoundingClientRect(), bubble=fitted.querySelector<HTMLElement>("[data-speech-bubble]");
        for(const image of fitted.querySelectorAll<HTMLImageElement>("[data-room-player]")) {
          const rect=image.getBoundingClientRect();
          if(rect.left<stage.left-1 || rect.top<stage.top-1 || rect.right>stage.right+1 || rect.bottom>stage.bottom+1)throw new Error(`Crowded cast attendee is outside the picture: ${image.alt}`);
          const headX=Number(image.dataset.headX ?? .4),headY=Number(image.dataset.headY ?? .04),headWidth=Number(image.dataset.headWidth ?? .2),headHeight=Number(image.dataset.headHeight ?? .16);
          const head={left:rect.left+rect.width*headX,right:rect.left+rect.width*(headX+headWidth),top:rect.top+rect.height*headY,bottom:rect.top+rect.height*(headY+headHeight)};
          const caption=bubble?.getBoundingClientRect();
          if(image.dataset.activeSpeaker === "true" && bubble && caption && Number(getComputedStyle(bubble).opacity)>.1 && head.left<caption.right && head.right>caption.left && head.top<caption.bottom && head.bottom>caption.top)throw new Error(`Crowded caption obscures an attendee's head: ${image.alt}`);
          if(image.dataset.activeSpeaker === "true" && bubble && Number(getComputedStyle(bubble).opacity)>.1) {
            const caret=fitted.querySelector<HTMLElement>("[data-speech-caret]")?.getBoundingClientRect();
            if(!caret || caret.right<head.left-12 || caret.left>head.right+12 || caret.bottom<head.top-12 || caret.top>head.bottom+12)throw new Error(`Speech caret misses the speaker's head: ${image.alt}`);
          }
        }
      }
      if(controlsInset)for(const node of activeRoot.querySelectorAll<HTMLElement>("[data-room-player], [data-room-player-name], [data-speech-bubble]")) {
        if(node.getBoundingClientRect().bottom>window.innerHeight-controlsInset+1)throw new Error("Required room content overlaps transport controls");
      }
      const nameNodes=Array.from(activeRoot.querySelectorAll<HTMLElement>("[data-room-player-name]"));
      if(!activeRoot.querySelector("[data-thinking-shot]"))for(const [index,name] of nameNodes.entries()) {
        const rect=name.getBoundingClientRect();
        if(rect.left<0 || rect.top<0 || rect.right>window.innerWidth+1 || rect.bottom>window.innerHeight+1)throw new Error("Participant name leaves the picture");
        for(const other of nameNodes.slice(index+1)) {
          const next=other.getBoundingClientRect();
          if(rect.left<next.right-1 && rect.right>next.left+1 && rect.top<next.bottom-1 && rect.bottom>next.top+1)throw new Error("Participant names overlap");
        }
      }
      const houseResult = activeRoot.querySelector<HTMLElement>("[data-house-result]:has([data-compact-empower])");
      const resultPlayers = activeRoot.querySelectorAll<HTMLElement>("[data-compact-empower] [data-empower-total]");
      const resultCopy = houseResult?.querySelector<HTMLElement>("[data-house-message] [data-speech-page-copy]");
      if (houseResult) {
        const room = houseResult.querySelector<HTMLElement>("[data-room-backdrop]");
        if (!room || houseResult.querySelectorAll("[data-room-backdrop]").length !== 1 || room.clientHeight !== houseResult.clientHeight || room.clientWidth !== houseResult.clientWidth)
          throw new Error("Empower result and House summary do not share one backdrop");
        if (!resultCopy || resultCopy.getBoundingClientRect().bottom > resultCopy.parentElement!.getBoundingClientRect().bottom + 1)
          throw new Error("House result caption leaves its reading area");
      }
      for (const player of resultPlayers) {
        const bounds = player.getBoundingClientRect();
        const scene = player.closest("[data-result-stage]")!.getBoundingClientRect();
        if (getComputedStyle(player).backgroundColor !== "rgba(0, 0, 0, 0)" || bounds.top < scene.top || bounds.bottom > scene.bottom + 1)
          throw new Error("Empower player has a panel or leaves the result stage");
        for (const label of player.querySelectorAll("p")) {
          const rect = label.getBoundingClientRect();
          if (rect.left < bounds.left || rect.right > bounds.right + 1 || rect.top < bounds.top || rect.bottom > bounds.bottom + 1)
            throw new Error(`Empower label leaves the player's space at frame ${frame}: ${label.textContent} ${JSON.stringify({rect,bounds})}`);
        }
        const fullBodyImg = player.querySelector<HTMLImageElement>("[data-empower-fullbody] img");
        if (fullBodyImg && fullBodyImg.getBoundingClientRect().height > 0 && houseResult) {
          const imgRect = fullBodyImg.getBoundingClientRect();
          const resultRect = houseResult.getBoundingClientRect();
          if (imgRect.bottom < resultRect.bottom - controlsInset - 12)
            throw new Error(`Empowered player is not standing on the floor: ${JSON.stringify({imgBottom: imgRect.bottom, floorBottom: resultRect.bottom - controlsInset})}`);
        }
      }
      const voteStage = activeRoot.querySelector<HTMLElement>("[data-vote-presentation]");
      if (voteStage && !activeRoot.querySelector("[data-in-scene-thinking], [data-thinking-vignette]")) {
        const ledger = voteStage.querySelector<HTMLElement>("[data-vote-ledger]")?.parentElement?.parentElement;
        const portrait = voteStage.querySelector<HTMLElement>('[data-solo-image="full-body"] [data-solo-portrait]');
        if (ledger && portrait && Number(getComputedStyle(portrait).opacity) > .1) {
          const stageRect = voteStage.getBoundingClientRect(), ledgerRect = ledger.getBoundingClientRect(), portraitRect = portrait.getBoundingClientRect();
          if (ledgerRect.bottom > portraitRect.top + 1)
            throw new Error(`Vote ledger overlaps or sits below the voter: ${JSON.stringify({ledgerRect, portraitRect})}`);
          if (portraitRect.bottom < stageRect.bottom - controlsInset - 16)
            throw new Error(`Voting player is not standing on the floor: ${JSON.stringify({stageRect, portraitRect})}`);
        }
      }
      const soloStage = activeRoot.querySelector<HTMLElement>('[data-solo-image="full-body"]');
      if (soloStage && !activeRoot.querySelector("[data-in-scene-thinking], [data-thinking-vignette]")) {
        const portrait = soloStage.querySelector<HTMLElement>("[data-solo-portrait]");
        const bubble = soloStage.querySelector<HTMLElement>("[data-speech-bubble]");
        const stageRect = soloStage.getBoundingClientRect();
        if (portrait && Number(getComputedStyle(portrait).opacity) > .1) {
          const portraitRect = portrait.getBoundingClientRect();
          if (portraitRect.bottom < stageRect.bottom - controlsInset - 16)
            throw new Error(`Solo full-body player is not standing on the floor: ${JSON.stringify({stageRect, portraitRect})}`);
          if (bubble && Number(getComputedStyle(bubble).opacity) > .1 && stageRect.width < 480 && stageRect.height - controlsInset >= 320) {
            const bubbleRect = bubble.getBoundingClientRect();
            if (bubble.dataset.diaryHouseQuestion === "true") {
              if (bubbleRect.top < portraitRect.top + portraitRect.height * 0.25)
                throw new Error(`Narrow diary House question overlaps contestant head: ${JSON.stringify({bubbleRect, portraitRect})}`);
            } else if (bubbleRect.bottom > portraitRect.top + 1)
              throw new Error(`Narrow solo speech bubble must sit above the player's head: ${JSON.stringify({bubbleRect, portraitRect})}`);
          }
          if (bubble && Number(getComputedStyle(bubble).opacity) > .1 && stageRect.width < 480 && stageRect.height - controlsInset < 320 && !soloStage.closest("[data-format-menu-stage]")) {
            const bubbleRect = bubble.getBoundingClientRect();
            const isBeside = bubbleRect.left >= portraitRect.left + portraitRect.width * 0.5;
            if (!isBeside) {
              const available = stageRect.height - controlsInset;
              if (portraitRect.height < available * 0.75) {
                throw new Error(`Short narrow full-body player must stay tall instead of shrinking below speech: ${JSON.stringify({stageRect, portraitRect, bubbleRect})}`);
              }
              const headY = Number(portrait.dataset.headY ?? .05), headHeight = Number(portrait.dataset.headHeight ?? .16);
              const headBottom = portraitRect.top + portraitRect.height * (headY + headHeight);
              if (bubbleRect.top < headBottom - 1) {
                throw new Error(`Short narrow solo speech bubble overlaps the player's head: ${JSON.stringify({headBottom, portraitRect, bubbleRect})}`);
              }
            }
          }
          if (bubble && Number(getComputedStyle(bubble).opacity) > .1 && !soloStage.closest("[data-format-menu-stage]") && bubble.dataset.diaryHouseQuestion !== "true" && stageRect.width >= 540) {
            const headX = Number(portrait.dataset.headX ?? .38), headY = Number(portrait.dataset.headY ?? .05), headWidth = Number(portrait.dataset.headWidth ?? .24), headHeight = Number(portrait.dataset.headHeight ?? .16);
            const head = { left: portraitRect.left + portraitRect.width * headX, right: portraitRect.left + portraitRect.width * (headX + headWidth), top: portraitRect.top + portraitRect.height * headY, bottom: portraitRect.top + portraitRect.height * (headY + headHeight) };
            const caret = soloStage.querySelector<HTMLElement>("[data-speech-tail], [data-speech-caret]")?.getBoundingClientRect();
            if (!caret || caret.left > head.right + 28 || caret.right < head.left - 28 || caret.bottom < head.top - 28 || caret.top > head.bottom + 28)
              throw new Error(`Solo speech caret misses the speaker's head: ${JSON.stringify({head, caret})}`);
          }
        }
      }
      const twoNamesSlots = Array.from(activeRoot.querySelectorAll<HTMLElement>("[data-two-names-portrait-slot]"));
      if (twoNamesSlots.length === 2) {
        const [leftSlot, rightSlot] = twoNamesSlots.map(slot => slot.getBoundingClientRect()) as [DOMRect, DOMRect];
        if (Math.abs(leftSlot.top - rightSlot.top) > 1 || Math.abs(leftSlot.height - rightSlot.height) > 1 || Math.abs(leftSlot.bottom - rightSlot.bottom) > 1) {
          throw new Error(`Two Names nominee portraits are misaligned at frame ${frame}: ${JSON.stringify({leftSlot, rightSlot})}`);
        }
        const stageRect = activeRoot.querySelector<HTMLElement>("[data-format-cue]")?.getBoundingClientRect();
        if (stageRect && (leftSlot.height < 24 || rightSlot.height < 24 || leftSlot.bottom > stageRect.bottom + 1)) {
          throw new Error(`Two Names nominee portraits lack readable space at frame ${frame}: ${JSON.stringify({leftSlot, rightSlot, stageRect})}`);
        }
      }
      const nomineeSelection = activeRoot.querySelector<HTMLElement>("[data-nominee-selection]");
      const nomineeChooserArt = nomineeSelection?.querySelector<HTMLElement>("[data-nominee-chooser-art]");
      const nomineeThinkingBubble = nomineeSelection?.querySelector<HTMLElement>("[data-in-scene-thinking]");
      const nomineeCamera = nomineeSelection?.querySelector<HTMLElement>("[data-thinking-camera]");
      const nomineeForeground = nomineeSelection?.querySelector<HTMLElement>("[data-thinking-foreground]");
      const eliminationStage = activeRoot.querySelector<HTMLElement>("[data-elimination-stage]");
      const eliminationPortrait = eliminationStage?.querySelector<HTMLElement>("[data-solo-portrait]");
      const eliminationOverlay = activeRoot.querySelector<HTMLElement>("[data-elimination-overlay]");
      if (eliminationStage) {
        if (eliminationStage.querySelector('[aria-label="Result players"]')) {
          throw new Error(`EliminationStage must not render the small top avatar bar at frame ${frame}`);
        }
        const houseCopy = eliminationStage.querySelector<HTMLElement>("[data-house-message] [data-speech-page-copy]");
        if (houseCopy && houseCopy.getBoundingClientRect().bottom > houseCopy.parentElement!.getBoundingClientRect().bottom + 1) {
          throw new Error(`Elimination House summary text leaves its reading area at frame ${frame}`);
        }
        if (houseCopy && Number(houseCopy.dataset.speechPageCount ?? "1") > 1 && (houseCopy.textContent?.trim().length ?? 0) <= 2) {
          throw new Error(`Elimination House summary collapsed into single-character pages at frame ${frame}`);
        }
      }
      const soloPortraitNode = activeRoot.querySelector<HTMLElement>("[data-solo-portrait]");
      const thinkingCamera = activeRoot.querySelector<HTMLElement>("[data-thinking-camera]");
      if (thinkingCamera && activeRoot.querySelector("[data-in-scene-thinking], [data-thinking-vignette]")) {
        const backdrop = thinkingCamera.querySelector<HTMLElement>("[data-room-backdrop]");
        const stage = (thinkingCamera.closest<HTMLElement>("[data-influence-stage], [data-werewolf-stage]") ?? thinkingCamera.parentElement)?.getBoundingClientRect();
        if (backdrop && stage) {
          const rect = backdrop.getBoundingClientRect();
          if (rect.top > stage.top + 1 || rect.left > stage.left + 1 || rect.right < stage.right - 1 || rect.bottom < stage.bottom - 1)
            throw new Error(`Thinking camera background letterboxed the stage: ${JSON.stringify({stage, backdrop: rect})}`);
        }
      }
      setResult(JSON.stringify({geometry:Array.from(document.querySelectorAll<HTMLElement>("[data-solo-image], [data-solo-portrait], [data-night-hunt], [data-doctor-save]")).map(node=>({tag:node.tagName,rect:node.getBoundingClientRect().toJSON()})),frame,formatOverlay:!!pill,roomLabel:!!label,castPage:room?.dataset.castPage,
        soloImage:document.querySelector<HTMLElement>("[data-solo-image]")?.dataset.soloImage,
        bubbleBorderWidth:speechBox && Number(getComputedStyle(speechBox).opacity) > .1 ? getComputedStyle(speechBox).borderTopWidth : undefined,
        houseResult: houseResult ? {copy:resultCopy?.textContent ?? "",players:resultPlayers.length} : undefined,
        walkthrough:walkthrough ? Number(walkthrough.dataset.walkthroughShot) : undefined,announcement:announcement?.dataset.formatAnnouncement,
        itemPlayers,
        castNames:nameNodes.filter(node=>{const r=node.getBoundingClientRect();return r.left>=0 && r.top>=0 && r.right<=window.innerWidth+1 && r.bottom<=window.innerHeight+1;}).map(node=>{const copy=node.querySelector<HTMLElement>("[data-speech-page-copy]");return {id:node.dataset.roomPlayerName,page:Number(copy?.dataset.speechPage ?? 0),text:copy?.textContent ?? ""};}),
        namePage:namePage?.dataset.speechPage,speechPage:speechPage?.dataset.speechPage,
        wolfForms:transformation ? Array.from(transformation.querySelectorAll<HTMLElement>("[data-wolf-form]")).map(node=>node.dataset.wolfForm) : null,
        visibleCopy:speechPage?.textContent,formalLabel:speechPage ? formalLabel?.textContent : undefined,
        speechPages:Array.from(activeRoot.querySelectorAll<HTMLElement>("[data-speech-page]")).map(page=>({page:page.dataset.speechPage,text:page.textContent})),
        castMembers:Array.from(activeRoot.querySelectorAll<HTMLElement>("[data-room-player]")).map(member=>member.dataset.roomPlayer),
        winnerMembers:Array.from(document.querySelectorAll<HTMLElement>("[data-winner-player]")).map(member=>member.dataset.winnerPlayer),
        winnerLayout:winner?.dataset.winnerLayout,winnerHeadings:winnerHeadings.map(heading=>heading.textContent),
        winnerGallery:winnerGallery && {height:winnerGallery.offsetHeight,availableHeight:winnerGallery.parentElement?.clientHeight},
        winnerStacked:winnerHero && winnerStandings && winnerStandings.top >= winnerHero.bottom - 1
          && Math.abs(winnerStandings.width - winnerHero.width) <= 1,
        winnerRoster:Array.from(winnerRoster?.children ?? []).map(group=>({
          heading:group.querySelector("h3")?.getBoundingClientRect().toJSON(),
          firstImage:group.querySelector("img")?.getBoundingClientRect().toJSON(),
        })),
        winnerPortraits:Array.from(winner?.querySelectorAll<HTMLElement>("[data-winner-player]") ?? []).map(row=>({
          placement:Number(row.dataset.placement),image:row.querySelector("img")?.getBoundingClientRect().toJSON(),
          name:row.querySelector("p")?.getBoundingClientRect().toJSON(),
          statusTop:row.querySelector("[data-winner-status]")?.getBoundingClientRect().top,
        })),
        twoNamesPortraits: twoNamesSlots.map(slot => ({
          id: slot.dataset.twoNamesPortraitSlot,
          cue: slot.closest<HTMLElement>("[data-format-cue]")?.dataset.formatCue,
          rect: slot.getBoundingClientRect().toJSON(),
        })),
        nomineeSelection: nomineeSelection ? {
          chooserArt: nomineeChooserArt?.getBoundingClientRect().toJSON(),
          cameraTransform: nomineeCamera?.style.transform ?? "",
          foregroundTransform: nomineeForeground?.style.transform ?? "",
          thinkingBubble: nomineeThinkingBubble ? nomineeThinkingBubble.getBoundingClientRect().toJSON() : null,
          thinkingOpacity: nomineeThinkingBubble ? Number(getComputedStyle(nomineeThinkingBubble).opacity) : 0,
          selectedCount: nomineeSelection.querySelectorAll('[data-selected="true"]').length,
        } : null,
        elimination: {
          stage: Boolean(eliminationStage),
          exited: eliminationStage?.dataset.eliminationExited ?? null,
          portraitFilter: eliminationPortrait ? getComputedStyle(eliminationPortrait).filter : null,
          soloPortraitRect: soloPortraitNode ? soloPortraitNode.getBoundingClientRect().toJSON() : null,
          overlayRect: eliminationOverlay ? eliminationOverlay.getBoundingClientRect().toJSON() : null,
          overlayOpacity: eliminationOverlay ? Number(getComputedStyle(eliminationOverlay).opacity) : 0,
        },
        winnerRecap:winnerRecapPage && {text:winnerRecapPage.textContent,pages:Number(winnerRecapPage.dataset.speechPageCount)}}));
      continueRender(handle);
    })().catch(cancelRender);
  },[frame,handle,expectedFormat,expectedPaged,expectedItemPlayers,controlsInset,expectedCircular]);
  return result ? <Artifact filename={`format-audit-${frame}.json`} content={result} /> : null;
}

function ViewerFrame({manifest,reference:singleReference,references,controlsInset=0}:ParityProps) {
  const frame = useCurrentFrame();
  const time = (frame + manifest.range.fromFrame) * 1000 / manifest.fps;
  const index = cueIndexAt(manifest.timeline,time);
  const reference = references?.[index] ?? singleReference;
  const sample = sampleTiming(manifest.timeline[index]!,time);
  const picture = reference.picture;
  const previousPicture = references?.[index - 1]?.picture;
  const nextPicture = references?.[index + 1]?.picture;
  const director = useMemo(() => {
    const value = new PresentationDirector({policy:werewolfWatchPolicy});
    if (picture.kind === "werewolf") value.load([picture.cue]);
    return value;
  },[picture]);
  useLayoutEffect(() => () => director.dispose(),[director]);
  const [ready] = useState(() => delayRender("Viewer comparison media/layout"));
  useLayoutEffect(() => {
    void (async () => {
      await document.fonts.ready;
      for (let pass=0;pass<3;pass++) {
        await Promise.all(Array.from(document.images).map(image => {
          image.loading = "eager";
          return image.decode();
        }));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }
      continueRender(ready);
    })().catch(cancelRender);
  },[ready]);
  const actor = manifest.cues[index]!.picture;
  const thought = sample.thought ? {...sample.thought,speaker:actor.kind === "thinking" ? actor.actor.name : "",
    roleLabel:actor.kind === "thinking" ? actor.roleLabel : undefined} : null;
  // An isolated thought omits its neighboring speech. Derive reference framing
  // from the viewer's original source cue, independently of the export binding.
  const lead = picture.kind === "werewolf" ? picture.cue.transformation?.durationMs ?? 0 : 0;
  const thoughtRoom = actor.kind === "thinking" && picture.kind === "werewolf" && !picture.scene && sample.elapsedMs >= lead
    ? werewolfPortraitRoom(picture.cue) : null;
  return <div className="flex h-full min-h-0 flex-col overflow-hidden bg-black text-white">
    {thoughtRoom && picture.kind === "werewolf" ? <>
      <div className="z-20 shrink-0 truncate border-b border-white/10 bg-black/80 px-4 py-2 text-xs text-white/60">{reference.label}</div>
      <div data-werewolf-stage className="relative flex min-h-0 flex-1 flex-col overflow-hidden"><SceneThinkingProvider thought={thought}>
        <PortraitRoom beat={thoughtRoom} backgroundUrl={werewolfBackdrop(picture.cue)} floorPerspective hideSpeech elapsedMs={sample.elapsedMs-lead} readingElapsedMs={sample.elapsedMs-lead} reducedMotion={manifest.reducedMotion} controlsInset={0} />
      </SceneThinkingProvider></div>
    </> : picture.kind === "werewolf-opening" ? <WerewolfOpeningFrame cue={picture.cue} elapsedMs={sample.elapsedMs} reduced={manifest.reducedMotion} /> : picture.kind === "werewolf" ? <SceneThinkingProvider thought={thought}><WerewolfWatchStage cue={picture.cue} scene={picture.scene} elapsed={sample.elapsedMs}
      previousCue={previousPicture?.kind === "werewolf" ? previousPicture.cue : undefined}
      previousScene={previousPicture?.kind === "werewolf" ? previousPicture.scene : null}
      nextCue={nextPicture?.kind === "werewolf" && !nextPicture.scene ? nextPicture.cue : undefined}
      reduced={manifest.reducedMotion} director={{manualAdvance:()=>{},setReady:()=>{},getSnapshot:()=>({...director.getSnapshot(),isPlaying:true}),getSpeechElapsedBaseMs:()=>sample.elapsedMs}}
      holding={false} contextLabel={reference.label} /></SceneThinkingProvider> : picture.kind === "influence" && picture.beat ? <>
      <div className="z-20 shrink-0 truncate border-b border-white/10 bg-black/80 px-4 py-2 text-xs text-white/60">{reference.label}</div>
      <div data-influence-stage className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden"><SceneThinkingProvider thought={thought}>
        {reference.activeFormatId && <ActiveFormatOverlay formatId={reference.activeFormatId} onOpen={() => {}} />}
        <VisualPresentationFrame previousSpeakerId={reference.previousRoomSpeakerId !== undefined ? reference.previousRoomSpeakerId : picture.beat.kind === "diary-highlight" ? (previousPicture?.kind === "influence" && previousPicture.beat?.kind === "diary-highlight" && previousPicture.beat.player.id === picture.beat.player.id ? picture.beat.player.id : previousPicture?.kind === "thinking" && previousPicture.actor.id === picture.beat.player.id ? picture.beat.player.id : null) : previousPortraitRoomSpeaker(picture.beat, previousPicture?.kind === "influence" ? previousPicture.beat ?? null : null)} previousBeat={previousPicture?.kind === "influence" ? previousPicture.beat ?? null : null} previousRooms={previousPicture?.kind === "influence" ? previousPicture.rooms : []} previousVoteLedger={previousPicture?.kind === "influence" ? previousPicture.ledger ?? null : null} beat={picture.beat} rooms={picture.rooms} elapsedMs={sample.elapsedMs} thoughtStartsAtCueStart={actor.kind === "thinking"} reducedMotion={manifest.reducedMotion} fullscreen controlsInset={controlsInset} roster={picture.roster} voteLedger={picture.ledger ?? undefined} houseLogoUrl={staticFile("logo.png")}/>
      </SceneThinkingProvider></div>
    </> : null}
    <FormatAudit key={frame} expectedCircular={manifest.game.slug.startsWith("composed-lobby-fallback")} controlsInset={controlsInset} expectedItemPlayers={manifest.game.slug.startsWith("composed-hunter-held-") && picture.kind==="werewolf" ? picture.cue.moment.snapshot.players.filter(player=>player.alive && player.items?.length).map(player=>player.id) : undefined} expectedFormat={reference.activeFormatId} expectedPaged={picture.kind === "influence" && picture.beat?.kind === "portrait-room" && picture.beat.paginateLargeCast === true && picture.beat.participants.length > 4 && (manifest.width < 600 || manifest.height < 374 || picture.beat.participants.length > 8)} />
  </div>;
}

function ExportFrame(props:ParityProps) {
  const frame=useCurrentFrame(),time=(frame+props.manifest.range.fromFrame)*1000/props.manifest.fps;
  const cue=props.manifest.cues[cueIndexAt(props.manifest.timeline,time)]!, picture=cue.picture;
  const count=picture.kind === "thinking" ? picture.room?.players.length ?? 0 : picture.kind === "influence" && picture.beat?.kind === "portrait-room" ? picture.beat.participants.length : 0;
  const paginatable=picture.kind === "thinking" ? picture.room?.paginateLargeCast === true : picture.kind === "influence" && picture.beat?.kind === "portrait-room" && picture.beat.paginateLargeCast === true;
  return <><ReplayFrame {...props} />{!props.prepare && <FormatAudit key={frame} expectedCircular={props.manifest.game.slug.startsWith("composed-lobby-fallback")} expectedItemPlayers={props.manifest.game.slug.startsWith("composed-hunter-held-") && picture.kind==="werewolf" ? picture.cue.moment.snapshot.players.filter(player=>player.alive && player.items?.length).map(player=>player.id) : undefined} expectedFormat={cue.activeFormatId} expectedPaged={paginatable && count > 4 && (props.manifest.width < 600 || props.manifest.height < 374 || count > 8)} />}</>;
}

/** Exercise the real Studio Player with an isolated selected moment. */
function StudioFrame({manifest,view,studioScale}:ParityProps & {view:"source"|"cut"}) {
  const frame=useCurrentFrame();
  const globalFrame=frame + manifest.range.fromFrame;
  const expectedCompositionFrame=view === "cut" ? frame : globalFrame;
  const ids=manifest.cues.map((_,index)=>`format-context-proof-${index}`);
  const cues=manifest.cues.map((cue,index)=>({...cue,momentId:ids[index]!}));
  const cue=cues[0]!;
  const omitted={...cue,momentId:"omitted",speech:{messageId:"omitted",speakerId:null,speaker:"Omitted neighbor",text:"OMITTED NEIGHBOR MUST NOT APPEAR"}};
  const selectedSource=cues.map((item,index)=>({id:ids[index]!,segments:[item]}));
  const source=view === "cut" ? [{id:"omitted",segments:[omitted]},...selectedSource] : selectedSource;
  const compiled={momentIds:ids,moments:ids.map((id,index)=>({id,startFrame:manifest.timeline[index]!.startFrame,contentFrame:manifest.timeline[index]!.startFrame,endFrame:manifest.timeline[index]!.endFrame,sourceOrder:index+(view === "cut" ? 1 : 0)})),
    cues,timeline:manifest.timeline,audio:manifest.audio,range:manifest.range};
  const [ready]=useState(()=>delayRender("Studio Player intended frame",{timeoutInMilliseconds:60000}));
  useLayoutEffect(()=>{
    let active=true;
    void (async()=>{
      for(let attempt=0;attempt<360;attempt++) {
        const content=document.querySelector<HTMLElement>(`[data-composition-frame="${expectedCompositionFrame}"]`);
        // Hidden portrait fallbacks are lazy in the browser and have no pixels
        // to contribute while the full-body art is visible.
        const imagesReady=(node:HTMLElement)=>Array.from(node.querySelectorAll("img")).filter(image=>image.getClientRects().length).every(image=>image.complete && image.naturalWidth>0);
        if(content && !content.querySelector("[data-scene-loading]") && imagesReady(content)) {
          await document.fonts.ready;
          await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
          if(!imagesReady(content)) continue;
          if(studioScale && studioScale > 0 && studioScale < 1 && content.clientWidth > 0) {
            const observedScale = content.getBoundingClientRect().width / content.clientWidth;
            if(Math.abs(observedScale - studioScale) > 0.05)
              throw new Error(`Expected scaled Studio Player (${studioScale}), observed scale ${observedScale}`);
          }
          const voteStage = content.querySelector<HTMLElement>("[data-vote-presentation]");
          const flying = voteStage?.querySelector<HTMLElement>("[data-ballot-collection]");
          const soloPortrait = voteStage?.querySelector<HTMLElement>("[data-solo-portrait]");
          const voterPortrait = voteStage?.querySelector<HTMLElement>('[data-ledger-current="true"] [data-voter-portrait]');
          if (voteStage && flying && soloPortrait && voterPortrait && voteStage.clientHeight > 0) {
            const stageBox = voteStage.getBoundingClientRect();
            const scaleY = stageBox.height / voteStage.clientHeight;
            const fromBox = soloPortrait.getBoundingClientRect();
            const toBox = voterPortrait.getBoundingClientRect();
            const flyBox = flying.getBoundingClientRect();
            if (Math.abs(toBox.width - fromBox.width) > 4) {
              const p = (flyBox.width - fromBox.width) / (toBox.width - fromBox.width);
              const expectedLeft = fromBox.left + (toBox.left - fromBox.left) * p;
              const expectedTop = fromBox.top + (toBox.top - fromBox.top) * p - Math.sin(p * Math.PI) * 48 * scaleY;
              if (p <= 0 || p >= 1 || Math.abs(flyBox.left - expectedLeft) > 3 || Math.abs(flyBox.top - expectedTop) > 3)
                throw new Error(`Scaled Studio ballot flight drifted from trajectory: ${JSON.stringify({ p, flyBox, expectedLeft, expectedTop, fromBox, toBox })}`);
            }
          }
          if(document.body.textContent?.includes("OMITTED NEIGHBOR MUST NOT APPEAR")) throw new Error("Studio exposed an omitted neighboring speech");
          if(active) continueRender(ready);
          return;
        }
        await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
      }
      throw new Error(`Studio Player did not present frame ${expectedCompositionFrame}: ${JSON.stringify({
        presented:Array.from(document.querySelectorAll<HTMLElement>("[data-composition-frame]")).map(node=>node.dataset.compositionFrame),
        pendingImages:Array.from(document.images).filter(image=>!image.complete || !image.naturalWidth).map(image=>image.src),
      })}`);
    })().catch(cancelRender);
    return ()=>{active=false;};
  },[expectedCompositionFrame,ready,studioScale]);
  const activeScale = studioScale && studioScale > 0 && studioScale < 1 ? studioScale : 1;
  const boxStyle = activeScale < 1
    ? {width: Math.round(manifest.width * activeScale), height: Math.round(manifest.height * activeScale)}
    : {width: "100%", height: "100%"};
  return <div className="format-proof-studio" style={boxStyle}>
    <style>{`.format-proof-studio [data-production-preview],.format-proof-studio [aria-label="Playable preview"]{width:100%;height:100%;display:flex;flex-direction:column;min-height:0;padding:0;border:0}
      .format-proof-studio [aria-label="Playable preview"] > :first-child,.format-proof-studio [aria-label="Playable preview"] > :last-child{display:none}
      .format-proof-studio [aria-label="Preview keyboard controls"]{width:100%;height:100%;min-height:0;flex:1;padding:0;border:0;border-radius:0}
      .format-proof-studio [data-preview-frame]{border:0;border-radius:0;box-shadow:none}`}</style>
    <ProductionPreview key={`${view}:${frame}`} base={manifest} source={source} compiled={compiled} selectedIds={ids} view={view}
      range={view === "cut" ? manifest.range : undefined}
      onActiveMomentChange={()=>{}} onViewChange={()=>{}} emptyLabel="Empty" readAnchor={()=>{const index=cueIndexAt(manifest.timeline,globalFrame*1000/manifest.fps);return {momentId:ids[index]!,offsetMs:(globalFrame-manifest.timeline[index]!.startFrame)*1000/manifest.fps};}}
      onAnchorChange={()=>{}} playback={{muted:true,volume:1}} onPlaybackChange={()=>{}} renderLayout={monitor=>monitor}
      onOpenHints={()=>{}} characterShortcuts={false} keyboardAvailable={()=>true} />
  </div>;
}

registerRoot(() => {
  const props = getInputProps<ParityProps>();
  const rangeDuration = Math.max(1, props.manifest.range.untilFrame - props.manifest.range.fromFrame);
  return <>
    <Composition id="Export" component={ExportFrame} width={props.manifest.width} height={props.manifest.height} fps={props.manifest.fps}
      durationInFrames={props.prepare ? props.manifest.timeline.length * 2 : rangeDuration} defaultProps={props}/>
    <Composition id="Viewer" component={ViewerFrame} width={props.manifest.width} height={props.manifest.height} fps={props.manifest.fps}
      durationInFrames={rangeDuration} defaultProps={props}/>
    <Composition id="StudioSource" component={StudioFrame} width={props.manifest.width} height={props.manifest.height} fps={props.manifest.fps}
      durationInFrames={rangeDuration} defaultProps={{...props,view:"source"}}/>
    <Composition id="StudioCut" component={StudioFrame} width={props.manifest.width} height={props.manifest.height} fps={props.manifest.fps}
      durationInFrames={rangeDuration} defaultProps={{...props,view:"cut"}}/>
  </>;
});
