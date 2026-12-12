export const snowflake = /^[0-9]{17,20}$/;
export const gameReference = /^[A-Za-z0-9_-]{1,128}$/;
export const discordContentLimit = 2000;
const legacyRoomSpoilerHeading = "**Live Werewolf spoiler for this room.**";
const attachmentSpoilerFlag = 1 << 3;
const newline = /\r\n?|\n/;

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  webhook_id?: string;
  type: number;
  content: string;
  author: { id: string; username?: string; bot?: boolean; system?: boolean };
  attachments?: Array<{ flags?: number }>;
  message_reference?: { message_id?: string; channel_id?: string; type?: number };
}

type RoomMessage = { id: string } & (
  | { speaker: "house" | "requesting_member" | "room_member"; text: string; disclosure?: never }
  | { speaker: "house"; disclosure: "live_werewolf_spoiler"; text?: never }
  | { speaker: "house"; disclosure: "game_recap"; replayUrl: string; text?: never }
);

function spoilerLine(line: string) {
  return line.length > 4 && line.startsWith("||") && line.endsWith("||");
}

function containsHouseDisclosure(message: DiscordMessage) {
  if (Array.isArray(message.attachments) && message.attachments.some(attachment =>
    typeof attachment?.flags === "number" && Boolean(attachment.flags & attachmentSpoilerFlag))) return true;
  const lines = message.content.split(newline).filter(line => line.trim());
  // The old heading is recognized only when reading historical House messages.
  return lines[0] === legacyRoomSpoilerHeading || lines.length > 0
    && lines.every(spoilerLine);
}

function announcementLink(value: unknown, origin: string) {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password || url.hash || url.href !== value) return;
  const [, section, slug, view, ...rest] = url.pathname.split("/");
  if (section !== "games" || !slug || !gameReference.test(slug) || rest.length) return;
  if (view === undefined && !url.search) return { url: value, view: "watch" as const, mystery: false };
  if (view === "replay" && (!url.search || url.search === "?audience=mystery")) {
    return { url: value, view: "replay" as const, mystery: Boolean(url.search) };
  }
}

function recapHistoryLink(message: DiscordMessage, origin: string) {
  if (message.message_reference) return;
  const [first, ...rest] = message.content.split(newline);
  const link = announcementLink(first, origin);
  return link?.view === "replay" && rest.some(spoilerLine) ? link.url : undefined;
}

export function roomContext(current: DiscordMessage, messages: DiscordMessage[], botId: string | undefined, origin?: string) {
  const cutoff = discordMessageTime(current.id) - 30 * 60_000;
  const seen = new Set<string>();
  const context = messages.flatMap<RoomMessage>(message => {
    if (!message || message.channel_id !== current.channel_id || message.webhook_id
      || (message.type !== 0 && message.type !== 19) || !message.author || message.author.system
      || !snowflake.test(message.id) || BigInt(message.id) >= BigInt(current.id)
      || discordMessageTime(message.id) < cutoff || seen.has(message.id)
      || typeof message.content !== "string") return [];
    const house = message.author.id === botId;
    if (message.author.bot && !house) return [];
    const replayUrl = house && origin ? recapHistoryLink(message, origin) : undefined;
    const liveReveal = house && containsHouseDisclosure(message);
    if (!liveReveal && !message.content.trim()) return [];
    seen.add(message.id);
    if (replayUrl) return [{ id: message.id, speaker: "house", disclosure: "game_recap", replayUrl }];
    if (liveReveal) return [{ id: message.id, speaker: "house", disclosure: "live_werewolf_spoiler" }];
    return [{ id: message.id,
      speaker: house ? "house" : message.author.id === current.author.id ? "requesting_member" : "room_member",
      text: message.content }];
  }).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  return { recent: context.slice(-12), repliedTo: context.find(message => message.id === directReplyId(current)) };
}

export function directReplyId(message: DiscordMessage) {
  const ref = message.message_reference;
  if (!ref || ref.channel_id !== message.channel_id || (ref.type !== undefined && ref.type !== 0)
    || !ref.message_id || !snowflake.test(ref.message_id) || BigInt(ref.message_id) >= BigInt(message.id)) return undefined;
  return ref.message_id;
}

export function discordMessageTime(id: string) {
  return Number((BigInt(id) >> 22n) + 1420070400000n);
}

export function destination(m: DiscordMessage, guild: string, room: string) {
  if (!m || (m.type !== 0 && m.type !== 19) || m.webhook_id || !m.author || m.author.bot || m.author.system
      || !snowflake.test(m.id) || !snowflake.test(m.channel_id) || !snowflake.test(m.author.id) || !m.content?.trim()) return null;
  if (m.guild_id === guild && m.channel_id === room) return "room" as const;
  if (!m.guild_id) return "dm" as const;
  return null;
}

export interface TurnAuthority { link: string; lane: "room" | "owner" | "staff" }
interface ConversationAuthority extends TurnAuthority { channel: string; member: string }

function sameConversation(binding: ConversationAuthority, message: DiscordMessage, authority: TurnAuthority) {
  return binding.channel === message.channel_id && binding.member === message.author.id
    && binding.link === authority.link && binding.lane === authority.lane;
}

const subjectKinds = ["game", "player", "agent", "season"] as const;
export interface Subject { kind: typeof subjectKinds[number]; id: string; replayUrl?: string }
export const subjectKey = ({ kind, id }: Subject) => `${kind}:${id}`;
const historySubjectKey = (reference: Subject) => `${subjectKey(reference)}:${reference.replayUrl ?? ""}`;

function subject(kind: Subject["kind"], id: unknown): Subject[] {
  return typeof id === "string" && gameReference.test(id) ? [{ kind, id }] : [];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function textResult(response: Pick<Response, "ok" | "json">) {
  if (!response.ok) return {};
  try {
    const result = record(await response.json());
    if (result.isError === true || !Array.isArray(result.content) || result.content.length !== 1) return {};
    const item = record(result.content[0]);
    return item.type === "text" && typeof item.text === "string" ? record(JSON.parse(item.text)) : {};
  } catch {
    return {};
  }
}

const subjectTools = new Set(["resolve_house_link", "read_game", "read_results", "list_games", "read_player", "read_agent", "read_season"]);

/** Keep selectors from typed House results, with no excerpts, media, or turn grants. */
export async function subjectsFromRead(name: unknown, args: unknown, response: Response) {
  if (typeof name !== "string" || !subjectTools.has(name)) return [];
  const result = await textResult(response.clone());
  const games = (items: unknown) => Array.isArray(items) ? items.flatMap(game => subject("game", record(game).id)) : [];
  switch (name) {
    case "resolve_house_link": {
      if (result.status !== "found") return [];
      if (result.kind === "player" || result.kind === "agent" || result.kind === "game") {
        return subject(result.kind, result.reference);
      }
      const replayUrl = result.url;
      if (result.kind === "replay" && typeof replayUrl === "string" && replayUrl.length <= 2048) {
        return subject("game", result.reference).map(reference => ({ ...reference, replayUrl }));
      }
      return [];
    }
    case "read_game": return subject("game", record(result.game).id);
    case "read_results": return subject("game", record(record(result.result).game).id);
    case "list_games": return games(result.games);
    case "read_player": return result.status === "found" ? subject("player", record(record(result.profile).identity).publicId) : [];
    case "read_agent": {
      const id = record(args).agent;
      return record(result.publicProfile).status === "found" || record(result.profile).id === id ? subject("agent", id) : [];
    }
    case "read_season": return [...subject("season", record(result.season).id), ...games(result.publicGames)];
    default: return [];
  }
}

type HouseApi = (action: string, body: object) => Promise<Response>;
export async function revalidateDmSubject(reference: Subject, grant: string, api: HouseApi) {
  try {
    if (reference.kind === "game") {
      const replayUrl = reference.replayUrl;
      const response = await api("validate", { grant, games: [reference.id], ...(replayUrl && { links: [replayUrl] }) });
      if (!response.ok) return false;
      const result = record(await response.json());
      return result.valid === true && (!replayUrl || Array.isArray(result.links) && result.links.includes(replayUrl));
    }
    const name = `read_${reference.kind}`;
    const args = { [reference.kind]: reference.id };
    const response = await api("mcp", { grant, method: "tools/call", name, args });
    return (await subjectsFromRead(name, args, response)).some(found => subjectKey(found) === subjectKey(reference));
  } catch {
    return false;
  }
}

export interface DmEntry {
  messageId: string;
  memberText: string;
  replyIds: string[];
  subject?: Subject;
  expires: number;
}

export interface DmHistory extends ConversationAuthority { entries: DmEntry[] }

export function availableDmHistory(history: DmHistory | undefined, message: DiscordMessage, authority: TurnAuthority, now = Date.now()) {
  if (!history || !sameConversation(history, message, authority)) return [];
  return history.entries.filter(entry => entry.expires > now);
}

export async function dmContext(entries: DmEntry[], message: DiscordMessage, allows: (reference: Subject) => Promise<boolean>) {
  const currentId = BigInt(message.id);
  const earlier = entries.filter(entry => entry.replyIds.some(id => BigInt(id) < currentId));
  const subjects = new Map<string, Subject>();
  for (const { subject } of earlier) {
    if (!subject) continue;
    subjects.delete(historySubjectKey(subject));
    subjects.set(historySubjectKey(subject), subject);
  }
  await Promise.all([...subjects].map(async ([key, reference]) => {
    if (!(await allows(reference))) subjects.delete(key);
  }));
  const available = earlier.filter(entry => !entry.subject || subjects.has(historySubjectKey(entry.subject)));
  const parentId = directReplyId(message);
  const direct = parentId && available.find(entry => entry.messageId === parentId || entry.replyIds.includes(parentId));
  return {
    memberMessages: available.map(entry => entry.memberText),
    recentSubjects: [...subjects.values()],
    repliedTo: direct ? {
      speaker: direct.messageId === parentId ? "requesting_member" : "house",
      memberMessage: direct.memberText,
      subject: direct.subject,
    } : undefined,
  };
}

export const discordReplyAttachmentLimit = 10;
export const discordReplyAttachmentByteLimit = 20 * 1024 * 1024;
export const discordReplyMultipartByteLimit = 25 * 1024 * 1024;
export const discordReplyImageRefLengthLimit = 2048;
const spoilerActions = ["none", "offer", "authorize"] as const;

export interface Reply {
  messages: string[];
  imageRefs: string[];
  spoiler: { action: typeof spoilerActions[number]; game: string };
  subject: Subject | { kind: "none"; id: "" };
}
export const replySchema = {
  type: "object", additionalProperties: false, required: ["messages", "imageRefs", "spoiler", "subject"],
  properties: {
    messages: { type: "array", items: { type: "string" } },
    imageRefs: { type: "array", maxItems: discordReplyAttachmentLimit, items: { type: "string" } },
    spoiler: {
      type: "object", additionalProperties: false, required: ["action", "game"],
      properties: { action: { type: "string", enum: spoilerActions }, game: { type: "string" } },
    },
    subject: {
      type: "object", additionalProperties: false, required: ["kind", "id"],
      properties: { kind: { type: "string", enum: ["none", ...subjectKinds] }, id: { type: "string" } },
    },
  },
};
const consentIntents = ["none", "direct", "matching_offer"] as const;
type ConsentIntent = typeof consentIntents[number];
export const consentSchema = {
  type: "object", additionalProperties: false, required: ["intent"],
  properties: { intent: { type: "string", enum: consentIntents } },
};

export type ReplyValidationReason = "shape" | "message" | "attachment_count" | "attachment_ref" | "subject" | "spoiler";

export class ReplyValidationError extends Error {
  constructor(readonly reason: ReplyValidationReason) {
    super("Invalid reply");
    this.name = "ReplyValidationError";
  }
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validatedReply(value: unknown): Reply {
  const { properties, required } = replySchema;
  const r = record(value);
  if (!hasExactKeys(r, required)) throw new ReplyValidationError("shape");
  if (!Array.isArray(r.messages) || !r.messages.every(text => typeof text === "string" && text.trim().length > 0)) {
    throw new ReplyValidationError("message");
  }
  if (!Array.isArray(r.imageRefs)) throw new ReplyValidationError("attachment_ref");
  if (r.imageRefs.length > discordReplyAttachmentLimit) throw new ReplyValidationError("attachment_count");
  if (!r.imageRefs.every(ref => typeof ref === "string" && ref.length <= discordReplyImageRefLengthLimit)) {
    throw new ReplyValidationError("attachment_ref");
  }

  const spoiler = record(r.spoiler);
  if (!hasExactKeys(spoiler, properties.spoiler.required) || typeof spoiler.game !== "string"
      || !spoilerActions.some(action => action === spoiler.action)
      || (spoiler.action !== "none" && !gameReference.test(spoiler.game))) {
    throw new ReplyValidationError("spoiler");
  }
  const subject = record(r.subject);
  if (!hasExactKeys(subject, properties.subject.required) || typeof subject.id !== "string"
      || (subject.kind === "none" ? subject.id !== "" : !subjectKinds.some(kind => kind === subject.kind) || !gameReference.test(subject.id))) {
    throw new ReplyValidationError("subject");
  }
  return value as Reply;
}

export function validatedConsent(value: unknown) {
  const parsed = record(value);
  const intent = consentIntents.find(intent => intent === parsed.intent);
  if (Object.keys(parsed).length !== 1 || !intent) throw new Error("Invalid spoiler decision");
  return intent;
}

export function discordReplyContent(text: string, liveRoomSpoiler: boolean) {
  if (!liveRoomSpoiler) return text;
  return text.split(newline).map(line => {
    if (!line.trim()) return line;
    // Keep arbitrary model prose from closing a spoiler or opening code formatting.
    const safe = line.replaceAll("|", "¦").replaceAll("`", "′").replaceAll("\\", "＼");
    return `||${safe}||`;
  }).join("\n");
}

export interface AnnouncementJob {
  id: string;
  lease: string;
  channelId: string;
  kind: "start" | "finish";
  facts: Record<string, unknown>;
  url: string;
}

export function readAnnouncementJob(value: unknown, channelId: string, origin: string): AnnouncementJob | null {
  const { id, lease, channelId: destination, kind, facts: snapshot, url } = record(value);
  const facts = record(snapshot);
  const link = announcementLink(url, origin);
  const { gameKind } = facts;
  if (typeof id !== "string" || !gameReference.test(id) || typeof lease !== "string" || !gameReference.test(lease)
      || destination !== channelId || (kind !== "start" && kind !== "finish")
      || (gameKind !== "influence" && gameKind !== "werewolf") || !link
      || Buffer.byteLength(JSON.stringify(facts)) > 8192) return null;
  const needsReplay = kind === "finish" || gameKind === "werewolf";
  if (link.view !== (needsReplay ? "replay" : "watch") || link.mystery !== (gameKind === "werewolf")) return null;
  return { id, lease, channelId, kind, facts, url: link.url };
}

export function discordAnnouncementContent(value: unknown, kind: "start" | "finish", link: string) {
  const reply = validatedReply(value);
  const [text] = reply.messages;
  if (reply.messages.length !== 1 || !text || text.includes("://") || text.includes("](")) throw new ReplyValidationError("message");
  if (reply.imageRefs.length) throw new ReplyValidationError("attachment_count");
  if (reply.spoiler.action !== "none" || reply.spoiler.game) throw new ReplyValidationError("spoiler");
  if (reply.subject.kind !== "none") throw new ReplyValidationError("subject");
  const content = link + "\n\n" + discordReplyContent(text.trim(), kind === "finish");
  if (content.length > discordContentLimit) throw new ReplyValidationError("message");
  return content;
}

export function discordAnnouncementPayload(content: string, nonce: unknown) {
  if (typeof nonce !== "string" || !nonce || nonce.length > 25) return null;
  return { content, flags: 4, nonce, enforce_nonce: true, allowed_mentions: { parse: [] } };
}

export function discordReplyForm(
  message: Pick<DiscordMessage, "id" | "channel_id">,
  text: string,
  images: Array<{ mimeType: string; data: string }>,
  liveRoomSpoiler: boolean,
  part: number | "error" = 0,
) {
  const content = discordReplyContent(text, liveRoomSpoiler);
  if (content.length > discordContentLimit) throw new RangeError("Discord message is too long");
  if (images.length > discordReplyAttachmentLimit) throw new RangeError("Too many Discord attachments");
  if (!content.trim() && !images.length) return null;
  if (part !== "error" && (!Number.isSafeInteger(part) || part < 0)) throw new RangeError("Invalid Discord reply part");
  const nonce = part === "error" ? `${message.id}-err` : part === 0 ? message.id : `${message.id}:${part.toString(36)}`;
  if (nonce.length > 25) throw new RangeError("Discord reply nonce is too long");
  const filename = (id: number) => `house-${id + 1}.png`;
  const attachments = images.map((_, id) => ({ id, filename: filename(id), ...(liveRoomSpoiler && { is_spoiler: true }) }));
  const payload = {
    content, flags: 4, nonce, enforce_nonce: true,
    allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: message.id, channel_id: message.channel_id, fail_if_not_exists: true },
    ...(attachments.length && { attachments }),
  };
  const form = new FormData();
  form.set("payload_json", JSON.stringify(payload));
  images.forEach((image, id) => {
    form.set(`files[${id}]`, new Blob([Buffer.from(image.data, "base64")], { type: image.mimeType }), filename(id));
  });
  return form;
}

const replyLink = /\[([^\[\]\r\n]+)\]\((https?:\/\/[^\s<>\])]+)\)|https?:\/\/[^\s<>\])]+/gi;
const resourcePaths = new Set(["agents", "games", "profile"]);

export function prepareReply(source: string, origin: string) {
  const links = new Set<string>();
  const parts: Array<string | { label?: string; href: string; needsValidation: boolean }> = [];
  let removedLink = false;
  let offset = 0;
  for (const match of source.matchAll(replyLink)) {
    const start = match.index;
    parts.push(source.slice(offset, start));
    offset = start + match[0].length;

    const [, rawLabel, destination] = match;
    const label = rawLabel?.replace(replyLink, "");
    const raw = destination ?? match[0].replace(/[.,!?]+$/, "");
    const trailing = destination === undefined ? match[0].slice(raw.length) : "";
    const href = URL.canParse(raw) ? new URL(raw) : null;
    if (href?.origin === origin && href.href.length <= 2048 && !href.username && !href.password) {
      const [, section, id] = href.pathname.split("/");
      if (id && section && resourcePaths.has(section)) {
        links.add(href.href);
        parts.push({ label, href: href.href, needsValidation: true });
        if (trailing) parts.push(trailing);
        continue;
      } else if (href.pathname === "/seasons" && /^\?season=[A-Za-z0-9_-]+$/.test(href.search) && !href.hash) {
        parts.push({ label, href: href.href, needsValidation: false });
        if (trailing) parts.push(trailing);
        continue;
      }
    }
    parts.push((label ?? "") + trailing);
    removedLink = true;
  }
  parts.push(source.slice(offset));

  return {
    links: [...links],
    render(allowed: ReadonlySet<string>) {
      let removed = removedLink;
      const text = parts.map(part => {
        if (typeof part === "string") return part;
        if (part.needsValidation && !allowed.has(part.href)) {
          removed = true;
          return part.label ?? "";
        }
        return part.label === undefined ? part.href : `[${part.label}](${part.href})`;
      }).join("");
      return removed ? text.trim() : text;
    },
  };
}

export async function withTurnFeedback<T>(
  discord: (path: string, init: RequestInit) => Promise<Response>,
  message: Pick<DiscordMessage, "id" | "channel_id">,
  reply: () => Promise<T>,
) {
  const channel = "/channels/" + message.channel_id;
  const reaction = channel + "/messages/" + message.id + "/reactions/" + encodeURIComponent("👀") + "/@me";
  const typing = new AbortController();
  async function signal(path: string, method: "POST" | "PUT" | "DELETE", cancel?: AbortSignal) {
    const deadline = AbortSignal.timeout(2500);
    try {
      const response = await discord(path, { method, signal: cancel ? AbortSignal.any([cancel, deadline]) : deadline });
      if (!response.ok && response.status !== 404) {
        console.log(JSON.stringify({ event: "discord_feedback_failed", method, status: response.status }));
      }
      return response.ok;
    } catch {
      if (!cancel?.aborted) console.log(JSON.stringify({ event: "discord_feedback_failed", method }));
      return undefined;
    }
  }
  let pending: Promise<void> | undefined;
  const refresh = () => {
    if (pending) return;
    pending = signal(channel + "/typing", "POST", typing.signal).then(() => { pending = undefined; });
  };
  refresh();
  const timer = setInterval(refresh, 7000);
  const acknowledged = signal(reaction, "PUT");
  try {
    return await reply();
  } finally {
    clearInterval(timer);
    typing.abort();
    if (await acknowledged !== false) await signal(reaction, "DELETE");
  }
}

export interface SpoilerOffer extends ConversationAuthority { game: string; reply: string; expires: number }
export function activeOffer(offer: SpoilerOffer | undefined, m: DiscordMessage, authority: TurnAuthority, now = Date.now()) {
  if (!offer || offer.expires <= now || !sameConversation(offer, m, authority)) return undefined;
  const parentId = directReplyId(m);
  return !m.message_reference || parentId === offer.reply ? offer : undefined;
}

interface SpoilerTarget { gameId: string; slug: string; settled: boolean }
export async function readSpoilerTarget(game: string, grant: string, api: HouseApi): Promise<SpoilerTarget | undefined> {
  try {
    const response = await api("spoiler", { grant, game });
    if (!response.ok) return undefined;
    const { gameId, slug, settled } = record(await response.json());
    if (typeof gameId === "string" && gameReference.test(gameId) && typeof slug === "string"
      && gameReference.test(slug) && typeof settled === "boolean") return { gameId, slug, settled };
    return undefined;
  } catch {
    return undefined;
  }
}

export async function spoilerOfferContext(offer: SpoilerOffer | undefined, grant: string, api: HouseApi) {
  if (!offer) return undefined;
  const target = await readSpoilerTarget(offer.game, grant, api);
  if (target?.gameId !== offer.game || offer.expires <= Date.now()) return undefined;
  return target.settled ? { settledGame: target.gameId } : { offer };
}

interface SpoilerOptions {
  message: DiscordMessage;
  authority: TurnAuthority;
  offer: SpoilerOffer | undefined;
  readTarget: (game: string) => Promise<SpoilerTarget | undefined>;
  interpret: (target: SpoilerTarget, matchingOffer: boolean) => Promise<ConsentIntent>;
  now?: () => number;
}

type SpoilerDecision = { action: "unavailable" | "ask_explicitly" | "offer_pending" }
  | { action: "settled" | "offer" | "reveal"; target: SpoilerTarget };

export async function decideSpoilerTurn(
  command: { action: "offer" | "authorize"; game: string },
  { message, authority, offer, readTarget, interpret, now = Date.now }: SpoilerOptions,
): Promise<SpoilerDecision> {
  const initial = await readTarget(command.game);
  if (!initial) return { action: "unavailable" };
  if (initial.settled) return { action: "settled", target: initial };
  const outstanding = () => offer?.game === initial.gameId && offer.expires > now() && sameConversation(offer, message, authority);
  if (command.action === "offer") return outstanding() ? { action: "offer_pending" } : { action: "offer", target: initial };

  const matching = () => activeOffer(offer, message, authority, now())?.game === initial.gameId;
  const intent = await interpret(initial, matching());
  const current = await readTarget(initial.gameId);
  if (current?.gameId !== initial.gameId) return { action: "unavailable" };
  if (current.settled) return { action: "settled", target: current };
  if (intent === "direct" || (intent === "matching_offer" && matching())) return { action: "reveal", target: current };
  return outstanding() ? { action: "offer_pending" } : { action: "ask_explicitly" };
}

export type AnnouncementCheckOutcome = "empty" | "handled" | "deferred" | "failed";

/**
 * When `HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL` is configured, every announcement
 * enqueue, retry, 429 backoff, and SQS outage fallback already guarantees a durable
 * SQS wakeup (drained by the long-polling loop once `readySocket` is ready). Checking
 * `announcement-claim` on Discord WebSocket `READY`/`RESUMED` reconnects would wake
 * Aurora PostgreSQL every 1–3 hours even when zero announcements exist.
 */
export function shouldCheckAnnouncementsOnGatewayReconnect(options: {
  announcementChannel: string | undefined;
  announcementQueueUrl: string | undefined;
}): boolean {
  return Boolean(options.announcementChannel?.trim() && !options.announcementQueueUrl?.trim());
}

/**
 * Drains ready announcements for one SQS wakeup and only permits deleting the
 * SQS message once the announcement queue reports empty (`{ job: null }`).
 * Transient claim failures or in-flight Discord turns retain the SQS wakeup for
 * visibility-timeout redelivery instead of stranding the pending announcement.
 */
export async function consumeAnnouncementWakeup(
  checkOnce: () => Promise<AnnouncementCheckOutcome>,
  maxBatch = 10,
): Promise<{ deleteMessage: boolean; outcome: AnnouncementCheckOutcome }> {
  let last: AnnouncementCheckOutcome = "empty";
  for (let i = 0; i < maxBatch; i++) {
    const outcome = await checkOnce();
    last = outcome;
    if (outcome === "empty") {
      return { deleteMessage: true, outcome: "empty" };
    }
    if (outcome === "deferred" || outcome === "failed") {
      return { deleteMessage: false, outcome };
    }
  }
  return { deleteMessage: false, outcome: last };
}
