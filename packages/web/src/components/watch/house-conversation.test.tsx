import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HouseConversation, HousePortrait, houseConversationLayout } from "./house-conversation";

const participants = ["Ada", "Basil"].map((name, index) => ({id: `seat-${index}`, name, color: "#f0bd76", portrait: {avatarUrl: `/avatars/${index}.png`, fullBodyReferenceUrl: null}}));
const layout = houseConversationLayout(1280, 720, participants.length);
const picture = (elapsedMs: number, reducedMotion = false) => renderToStaticMarkup(<HouseConversation
  layout={layout} participants={participants} speakerId="seat-1" previousSpeakerId="seat-0" elapsedMs={elapsedMs}
  text="Keep the lower edge clear." caption="To Ada" context={<div data-test-board />}
  renderLabel={participant => participant.name} renderParticipantInfo={participant => <span data-test-coins={participant.id}>2</span>}
  reducedMotion={reducedMotion}
/>);

describe("sampled House conversation", () => {
  test("speaker focus is reversible and a reduced-motion shot cuts directly to its held picture", () => {
    const start = picture(0), middle = picture(200), held = picture(450);
    expect(start).not.toBe(middle); expect(middle).not.toBe(held);
    expect(picture(0)).toBe(start);
    expect(picture(200)).toBe(middle);
    expect(picture(0, true)).toBe(held);
    expect(held).toContain("data-speech-tail");
    expect(held).toContain("data-test-board");
    expect(held).toContain('data-test-coins="seat-1"');
    expect(held).toContain('data-conversation-participant="seat-0"');
    expect(held).toContain('data-conversation-participant="seat-1"');
  });
  test("frozen portrait crop and full-body detail share one asset component", () => {
    const source = {avatarUrl:null, fullBodyReferenceUrl:"/body.png", portraitCrop:{sourceUrl:"/body.png",x:.2,y:.1,width:.4,height:.4}};
    const portrait = renderToStaticMarkup(<HousePortrait source={source} />);
    const body = renderToStaticMarkup(<HousePortrait source={source} body />);
    expect(portrait).toContain("width:250%");
    expect(portrait).toContain("left:-50%");
    expect(body).toContain("object-fit:contain");
    expect(body).not.toContain("width:250%");
  });
});
