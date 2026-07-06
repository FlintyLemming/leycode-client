import type { TimelineEvent } from "@shared/contract";

const CAP = 50;

/** 本地事件时间线：内存态、近 50 条、不持久化（spec §7.4）。 */
export class Timeline {
  private events: TimelineEvent[] = [];
  private nextId = 1;

  push(kind: TimelineEvent["kind"], title: string, detail: string): TimelineEvent {
    const ev: TimelineEvent = { id: this.nextId++, at: new Date().toISOString(), kind, title, detail };
    this.events = [ev, ...this.events].slice(0, CAP);
    return ev;
  }

  list(): TimelineEvent[] {
    return [...this.events];
  }
}
