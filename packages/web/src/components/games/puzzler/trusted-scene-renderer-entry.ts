/** House-built stage. Competition packages supply validated scene data. */
export { SceneStage as PuzzlerStage } from "./scene-stage";
export { prepareSceneTimeline as preparePuzzlerTimeline, sampleScene as samplePuzzler } from "./scene-timing";
export const rendererProtocolVersion = 1;
declare const PUZZLER_FONT_DATA: string;
declare const PUZZLER_FONT_LICENSE: string;
export const fontData = PUZZLER_FONT_DATA;
export const fontLicense = PUZZLER_FONT_LICENSE;
export const fontFamily = "HousePuzzlerInterV2";
