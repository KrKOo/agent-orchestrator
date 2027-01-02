import type { AppDeps } from "../src/deps";
import type { MatrixService } from "../src/matrix";
import type { Clock } from "../src/matrix-dashboard";
import { testDeps } from "./helpers";

export const ALICE = "@alice:ex.org";
export const BOT = "@bot:ex.org";
export const ROOM = "!room:ex.org";

export const MATRIX = { homeserverUrl: "https://hs.test", accessToken: "syt_tok", userId: BOT, allowedUsers: [ALICE] };

/** The `body` field of a request our client sent (its own JSON). */
export function sentBody(init: RequestInit): string {
  const parsed: unknown = JSON.parse(String(init.body));
  return typeof parsed === "object" && parsed !== null && "body" in parsed ? String(parsed.body) : "";
}

export interface Sent {
  roomId: string;
  msgtype: string;
  body: string;
  formatted_body?: string;
  "m.mentions"?: unknown;
}

/** A homeserver that accepts every send and join; `sent` records the sends in order. */
function homeserver(): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const send = /\/rooms\/([^/]+)\/send\//.exec(path);
    if (send) {
      sent.push({ roomId: decodeURIComponent(send[1]!), ...(JSON.parse(String(init.body)) as Omit<Sent, "roomId">) });
      return Response.json({ event_id: `$e${sent.length}` });
    }
    const join = /\/rooms\/([^/]+)\/join$/.exec(path);
    if (join) return Response.json({ room_id: decodeURIComponent(join[1]!) });
    return Response.json({ errcode: "M_UNRECOGNIZED" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, sent };
}

export function setup(matrix: Record<string, unknown> = {}, config: Record<string, unknown> = {}): {
  deps: AppDeps;
  svc: MatrixService;
  sent: Sent[];
  say: (text: string, sender?: string, roomId?: string) => Promise<string[]>;
} {
  const hs = homeserver();
  const deps = testDeps({ config: { ...config, matrix: { ...MATRIX, ...matrix } }, matrixFetch: hs.fetch });
  const svc = deps.matrix!;
  let eventNo = 0;
  /** Sends `text` into `roomId` and returns the bodies the bot sent in reaction (earlier queued sends excluded). */
  const say = async (text: string, sender = ALICE, roomId = ROOM): Promise<string[]> => {
    await svc.flush();
    const before = hs.sent.length;
    await svc.handleMessage({ roomId, eventId: `$in${++eventNo}`, sender, body: text, msgtype: "m.text" });
    await svc.flush();
    return hs.sent.slice(before).map((s) => s.body);
  };
  return { deps, svc, sent: hs.sent, say };
}

/** Lets everything that waits for no timer finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export class FakeClock implements Clock {
  private t = 0;
  private wall = Date.now();
  private timers: { at: number; fn: () => void }[] = [];
  now = (): number => this.wall + this.t;
  monotonic = (): number => this.t;
  /** Sets the host's clock, as a time correction does; timers go on. */
  shift(ms: number): void {
    this.wall += ms;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.t + ms, fn };
    this.timers.push(timer);
    return () => void (this.timers = this.timers.filter((x) => x !== timer));
  }
  get pending(): number {
    return this.timers.length;
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}
