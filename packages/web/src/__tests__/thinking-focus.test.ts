import {expect,test} from "bun:test";
import {thinkingFocus} from "../components/watch/thinking-focus";
import {thoughtTiming,sampleThought,thoughtSpeechBoundaries} from "../components/watch/thinking-timing";
for(const [width,height] of [[3440,1440],[1280,720],[390,700],[640,250]]) test(`thinking framing stays readable at ${width}x${height}`,()=>{
 const face={left:width!*.3,top:height!*.2,width:60,height:80};
 const layout=thinkingFocus(width!,height!,face,1);
 expect(layout.box.left).toBeGreaterThanOrEqual(0);expect(layout.box.top).toBeGreaterThanOrEqual(0);
 expect(layout.box.left+layout.box.width).toBeLessThanOrEqual(width!);
 expect(layout.box.top+layout.box.height).toBeLessThanOrEqual(height!);
 expect(layout.box.height).toBeGreaterThan(100);
 expect(layout.head.x).toBeGreaterThan(0);expect(layout.head.y).toBeGreaterThan(0);
 expect(layout.head.x<layout.box.left || layout.head.y<layout.box.top).toBe(true);
 expect(thinkingFocus(width!,height!,face,0).mediaStyle.transform).toBe('translate(0px, 0px) scale(1)');
 expect(thinkingFocus(width!,height!,face,.2,true,true).mediaStyle).toEqual(thinkingFocus(width!,height!,face,1,true).mediaStyle);
});
test('thought never overlaps speech, and reads only after camera entrance',()=>{
 const speech={showAtMs:650,readAtMs:850,hideAtMs:6000,hiddenAtMs:6200};
 const thought=thoughtTiming('One deliberate thought.',speech)!;
 const shifted=thoughtSpeechBoundaries(speech,thought)!;
 for(let time=0;time<shifted.hiddenAtMs;time+=25){
  const frame=sampleThought(time,thought);
  if(frame){expect(time).toBeLessThan(shifted.showAtMs);if(frame.opacity>0)expect(frame.focus).toBe(1);}
 }
 expect(sampleThought(shifted.showAtMs,thought)).toBeNull();
 expect(sampleThought(thought.insertAt+thought.returnAtMs+450,thought)).toMatchObject({opacity:0,focus:.5});
});

for (const width of [1280, 3440]) test(`right-side scene heads keep thoughts on the left at ${width}px`, () => {
 const face={left:width / 2 - 40,top:140,width:80,height:100};
 // Focal scene framing can center a head that belongs to the right of the source image.
 const right=thinkingFocus(width,720,face,1,false,false,"right");
 const left=thinkingFocus(width,720,face,1,false,false,"left");
 expect(right.head.x).toBeGreaterThan(width / 2);
 expect(right.box.left+right.box.width).toBeLessThan(right.head.x-right.radius*.65);
 expect(right.head.x).toBeCloseTo(width-left.head.x);
 expect(right.box.left).toBeCloseTo(width-left.box.left-left.box.width);
 expect(thinkingFocus(width,720,face,0,false,false,"right").mediaStyle.transform).toBe("translate(0px, 0px) scale(1)");
 const mobile=thinkingFocus(390,700,face,1,false,false,"right");
 expect(mobile.faceOnRight).toBe(false);
 expect(mobile.head.y).toBeLessThan(mobile.box.top);
});

test("composed short rooms keep a readable thought beside the head without changing tall framing", () => {
 const face = {left:70,top:50,width:30,height:35};
 const compact = thinkingFocus(360,208,face,1,false,false,"left",true);
 expect(compact.box.height).toBeGreaterThan(100);
 expect(compact.box.width).toBeGreaterThan(160);
 expect(compact.box.left).toBeGreaterThan(compact.head.x);
 expect(compact.box.top + compact.box.height).toBeLessThanOrEqual(208);
 expect(thinkingFocus(390,700,face,1,false,false,"left",true)).toEqual(thinkingFocus(390,700,face,1,false,false,"left"));
});

test("layered thinking zoom pins all four background edges (zero letterboxing) while foreground scales with 3D parallax", () => {
 for (const [width, height] of [[3440, 1440], [1920, 1080], [1280, 720], [390, 700], [640, 250]]) {
  // Top-near full-body head (the exact geometry that previously pulled the top edge down into a black bar).
  const face = { left: width! * 0.44, top: height! * 0.05, width: width! * 0.09, height: height! * 0.14 };
  for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
   const layered = thinkingFocus(width!, height!, face, progress, false, false, "left", false, true);
   const bg = layered.backgroundTransform;
   const fg = layered.foregroundTransform;
   // Background NEVER exposes a black edge on top, bottom, left, or right.
   expect(bg.x).toBeLessThanOrEqual(0.001);
   expect(bg.y).toBeLessThanOrEqual(0.001);
   expect(bg.x + width! * bg.scale).toBeGreaterThanOrEqual(width! - 0.001);
   expect(bg.y + height! * bg.scale).toBeGreaterThanOrEqual(height! - 0.001);
   if (progress > 0) {
    // 3D depth separation: foreground zooms closer and faster than the distant room backdrop.
    expect(fg.scale).toBeGreaterThan(bg.scale);
    // Background still moves gently so the room feels alive rather than frozen.
    expect(bg.scale).toBeGreaterThan(1);
   }
   // Single-layer baked scenes (layered = false) also strictly clamp all four edges.
   const baked = thinkingFocus(width!, height!, face, progress, false, false, "left", false, false);
   expect(baked.foregroundTransform.x).toBeLessThanOrEqual(0.001);
   expect(baked.foregroundTransform.y).toBeLessThanOrEqual(0.001);
   expect(baked.foregroundTransform.x + width! * baked.foregroundTransform.scale).toBeGreaterThanOrEqual(width! - 0.001);
   expect(baked.foregroundTransform.y + height! * baked.foregroundTransform.scale).toBeGreaterThanOrEqual(height! - 0.001);
  }
 }
});
