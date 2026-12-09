import {expect,test} from "bun:test";
import {bubbleChromeMetrics, bubbleFontRange, fitBubbleText, type BubbleBudget} from "../components/watch/bubble-typography";
const measure = (text:string,width:number,font:number) => Math.max(1,Math.ceil(text.length * font * .5 / width)) * font * 1.4;
const budget:BubbleBudget = {width:480,height:300,chrome:66,padding:18,maxFont:28,minFont:18};
test("video-sized bubbles retain large type and all text across pages", () => {
 const text="I need to hear your explanation before deciding where I stand. ".repeat(40);
 const fit=fitBubbleText(text,{...budget,width:720,height:360,...bubbleFontRange(720,false)},measure);
 expect(fit.fontSize).toBeGreaterThanOrEqual(36);
 expect(fit.pages.length).toBeGreaterThan(1);
 expect(fit.pages.join("")).toBe(text);
 for(const page of fit.pages) expect(measure(page,682,fit.fontSize)+budget.chrome+22).toBeLessThanOrEqual(fit.height);
});
test("short dialogue uses larger type and a snug bubble without changing padding", () => {
 const fit=fitBubbleText("Why did you change your vote?",budget,measure);
 expect(fit.fontSize).toBe(28);expect(fit.height).toBeLessThan(150);expect(fit.pages).toHaveLength(1);
 expect(fit.height).toBeGreaterThanOrEqual(budget.chrome + measure(fit.pages[0]!,442,fit.fontSize));
});
test("a snug reply fits inside both sides of a two-pixel outline", () => {
 const text="I want to hear the plan before we commit.";
 const fit=fitBubbleText(text,{width:720,height:309,chrome:68,padding:18,maxFont:46,minFont:38},measure);
 expect(fit.pages).toEqual([text]);
 expect(measure(text,fit.width-36-4,fit.fontSize)+68).toBeLessThanOrEqual(fit.height);
});
test("all pages use the tallest page's single frame and preserve every character", () => {
 const text="I need to hear your explanation before deciding where I stand. ".repeat(40);
 const fit=fitBubbleText(text,budget,measure);
 expect(fit.pages.length).toBeGreaterThan(2);expect(fit.pages.join("")).toBe(text);
 expect(fit.fontSize).toBe(18);
 for(const page of fit.pages) expect(measure(page,442,fit.fontSize)+budget.chrome+22).toBeLessThanOrEqual(fit.height);
 expect(fit.height).toBeLessThanOrEqual(budget.height);
 expect(fitBubbleText(text,budget,measure)).toEqual(fit);
});
test("compact frames shrink type before adding pages, without shrinking margins", () => {
 const text="Give me a reason to change my mind.";
 const small={...budget,width:220,height:120,chrome:42,padding:10,maxFont:20,minFont:12};
 const fit=fitBubbleText(text,small,measure);
 expect(fit.fontSize).toBeLessThanOrEqual(20);expect(fit.pages.join("")).toBe(text);
 expect(fit.height).toBeLessThanOrEqual(120);
});

test("a very short reply narrows without reducing its type or changing its line count", () => {
 const fit=fitBubbleText("Agreed.",budget,measure);
 expect(fit.width).toBe(240);expect(fit.fontSize).toBe(28);expect(fit.pages).toEqual(["Agreed."]);
});

test("short dialogue reserves the measured speaker label width without shrinking its text", () => {
 const fit=fitBubbleText("Agreed.",{...budget,minWidth:430},measure);
 expect(fit.width).toBe(430);expect(fit.fontSize).toBe(28);expect(fit.pages).toEqual(["Agreed."]);
 const narrow=fitBubbleText("Agreed.",{...budget,width:300,minWidth:430},measure);
 expect(narrow.width).toBe(300);
});

test("a tight bubble moves its counter to the header rather than producing character pages", () => {
 const text="Give me a reason to change my mind. ".repeat(10);
 const fit=fitBubbleText(text,{width:440,height:76,chrome:50,padding:10,maxFont:20,minFont:12},measure);
 expect(fit.footerHeight).toBe(0);expect(fit.pages.join("")).toBe(text);
 expect(fit.pages.length).toBeLessThan(12);
 for(const page of fit.pages) expect(measure(page,418,fit.fontSize)+50).toBeLessThanOrEqual(fit.height);
});

test("shorter wide bubbles and narrow mobile bubbles shrink type toward the 14px floor so more text fits", () => {
 const text="Meta Spark's wording slip isn't a wolf tell, and two votes can't hit majority unless someone else moves off the abstain pile before tonight closes.";
 const embeddedRange = bubbleFontRange(720, false, 190);
 expect(embeddedRange.minFont).toBeGreaterThanOrEqual(14);
 expect(embeddedRange.minFont).toBeLessThanOrEqual(18);
 const embeddedChrome = bubbleChromeMetrics(720, 190, false);
 expect(embeddedChrome.padding).toBe(12);
 expect(embeddedChrome.headerFontSize).toBe(14);
 const embeddedFit = fitBubbleText(text, {width:720, height:190, chrome:embeddedChrome.padding*2+4+embeddedChrome.headerLineHeight+embeddedChrome.headerMarginBottom, padding:embeddedChrome.padding, ...embeddedRange}, measure);
 expect(embeddedFit.pages).toHaveLength(1);

 const mobileRange = bubbleFontRange(366, false, 174);
 expect(mobileRange.minFont).toBe(14);
 const mobileChrome = bubbleChromeMetrics(366, 174, false);
 expect(mobileChrome.padding).toBe(12);
 const mobileFit = fitBubbleText(text, {width:366, height:174, chrome:mobileChrome.padding*2+4+mobileChrome.headerLineHeight+mobileChrome.headerMarginBottom, padding:mobileChrome.padding, ...mobileRange}, measure);
 expect(mobileFit.pages).toHaveLength(1);
 expect(mobileFit.fontSize).toBeGreaterThanOrEqual(14);

 const fullHdChrome = bubbleChromeMetrics(720, 360, false);
 expect(fullHdChrome.padding).toBe(18);
 expect(fullHdChrome.headerFontSize).toBe(16);
});
