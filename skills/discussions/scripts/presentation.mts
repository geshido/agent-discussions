import { stripVTControlCharacters } from "node:util";

export const STORE_ERROR_ID = "store-error";

/** Read-only projection shared by the sidebar and footer. */
export interface DiscussionSummary {
  id: string;
  title: string;
  summary: string;
  status: "open" | "deferred" | "done";
  unread: boolean;
  archived?: boolean;
  sourceState?: string;
}
export interface DiscussionMessagePreview {
  body: string;
  unread: boolean;
}
export interface DiscussionSource {
  list(): readonly DiscussionSummary[];
  messages?(id: string): readonly DiscussionMessagePreview[];
  subscribe?(changed: () => void): () => void;
}
/** Source content is text, never terminal control data or instructions. */
export function displayText(value: string): string {
  return stripVTControlCharacters(value.slice(0, 16_384))
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}
