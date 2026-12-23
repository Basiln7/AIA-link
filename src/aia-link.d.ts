export type LinkStatus = 'invited' | 'pending' | 'active' | 'rejected' | 'revoked' | 'cancelled' | 'expired' | 'failed';
type Awaitable<T> = T | Promise<T>;

/** A connection someone else asked for (you receive). */
export interface IncomingLink {
  id: string; name: string; status: LinkStatus; code_hash: string; code_expires_at: string; bad_codes: number; created_at: string;
  sender?: { name: string; site: string }; events?: string[]; secret?: string; requested_at?: string; decided_at?: string;
}
/** A connection you asked for (you send). */
export interface OutgoingLink {
  id: string; url: string; secret: string; events: string[]; status: LinkStatus; receiver_name: string; requested_at: string;
  checked_at?: string; last_error?: string;
}
export interface Store<L> { get(id: string): Awaitable<L | null | undefined>; put(link: L): Awaitable<unknown>; }
export interface AppEvent<T = any> { id: string; type: string; version: number; timestamp: string; data: T; }
export interface Job {
  id: string; link_id: string; type: string; data: unknown; timestamp: string;
  status: 'pending' | 'delivered' | 'failed'; attempts: number; next_at: string; last_error?: string;
}
export interface Outbox { put(job: Job): Awaitable<unknown>; due(isoTime: string): Awaitable<Job[]>; }
export interface Reply { status: number; body: any; }

export const VERSION: 1;
export const RETRY_MINUTES: number[];
export function newSecret(): string;
export function sign(secret: string, id: string, timestamp: number | string, body: string): string;
export function verify(secret: string, headers: Record<string, any>, rawBody: string): boolean;

export function createInvite(store: Store<IncomingLink>, opts: { name: string; baseUrl: string }): Promise<{ link: IncomingLink; url: string; code: string }>;
export function newCode(store: Store<IncomingLink>, id: string): Promise<string | null>;
export function approve(store: Store<IncomingLink>, id: string): Promise<IncomingLink | null>;
export function reject(store: Store<IncomingLink>, id: string): Promise<IncomingLink | null>;
export function disconnect(store: Store<IncomingLink>, id: string): Promise<IncomingLink | null>;
export function handleIncoming(store: Store<IncomingLink>, request: {
  id: string | null | undefined; headers: Record<string, any>; rawBody: string; accept?: string[]; receiverName?: string;
  onEvent?(link: IncomingLink, event: AppEvent): Awaitable<unknown>;
  isDuplicate?(link: IncomingLink, eventId: string): Awaitable<boolean>;
  markProcessed?(link: IncomingLink, eventId: string): Awaitable<unknown>;
}): Promise<Reply>;

export function requestConnection(opts: { url: string; code: string; sender: { name: string; site?: string }; events: string[] }): Promise<OutgoingLink>;
export function checkStatus(link: OutgoingLink): Promise<LinkStatus>;
export function sendEvent(link: OutgoingLink, type: string, data: unknown, eventId?: string, timestamp?: string): Promise<Reply>;
export function cancel(link: OutgoingLink): Promise<void>;
export function queueEvent(outbox: Outbox, link: OutgoingLink, type: string, data: unknown): Promise<Job | null>;
export function flushOutbox(outbox: Outbox, store: Store<OutgoingLink>, opts?: { retryMinutes?: number[] }): Promise<{ delivered: number; retrying: number; failed: number; waiting: number }>;
