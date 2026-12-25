export type Role = 'inbox' | 'sent' | 'archive' | 'trash' | 'spam';
export type AccountType = 'google' | 'microsoft' | 'demo';

export interface Address { name: string; address: string }
export interface AttachmentInfo { id: string; name: string; type: string; size: number }

export interface Folder { id: string; name: string; role: Role | null }

export interface RemoteMessage {
  id: string;
  threadId: string;
  folderId: string;
  /** Tag names. */
  tags: string[];
  from: Address;
  to: Address[];
  cc: Address[];
  subject: string;
  text: string;
  html: string | null;
  /** Milliseconds since 1970. */
  date: number;
  unread: boolean;
  starred: boolean;
  /** Message-ID and References headers, for replies. */
  messageId: string;
  references: string;
  attachments: AttachmentInfo[];
}

/** Where a sync writes what it found. */
export interface Sink {
  folders(list: Folder[]): void;
  tags(names: string[]): void;
  upsert(messages: RemoteMessage[]): void;
  /** Drops messages. With `folderId`, only those the app still has in that folder. */
  remove(ids: string[], folderId?: string): void;
  /** Drops every message (of one folder, if named) that is not in the set, after a full read. */
  keepOnly(ids: Set<string>, folderId?: string): void;
}

export interface Provider {
  readonly type: AccountType;
  /** Reads what changed since `cursor`; returns the next cursor. */
  sync(cursor: string | null, sink: Sink): Promise<string>;
  setFlags(ids: string[], flags: { unread?: boolean; starred?: boolean }): Promise<void>;
  move(ids: string[], folder: Folder): Promise<void>;
  changeTags(messages: { id: string; tags: string[] }[], add: string[], remove: string[]): Promise<void>;
  createFolder(name: string): Promise<Folder>;
  renameFolder(folder: Folder, name: string): Promise<void>;
  deleteFolder(folder: Folder): Promise<void>;
  /** Renames (or with null, removes) a tag at the provider. `tagged` are the messages that carry it. */
  renameTag(from: string, to: string | null, tagged: { id: string; tags: string[] }[]): Promise<void>;
  attachment(messageId: string, attachmentId: string): Promise<Buffer>;
  readonly maxMessageBytes: number;
  send(mime: Buffer, threadId: string | null): Promise<void>;
}

/** The request may or may not have reached the provider, so it must not be repeated. */
export class UncertainSendError extends Error {}
