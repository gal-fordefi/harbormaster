// Engine: whether an `inbox` action with a `dedupeKey` files a new item.
// Pure. An item with the same key holds the new one back while it is open
// or snoozed, and for good once it was dismissed (resolved by a `dismiss`
// button or a plain dismiss): a dismissal is the user saying "never this
// again", and items are never pruned from the inbox file, so it persists.
// An item resolved by another button (Investigate → createTask, Open)
// holds nothing back: the thing may come back after it was dealt with.

import type { InboxItem } from "../contracts/inbox.js";

export interface InboxDedupeHold {
  /** The item that holds the new one back. */
  itemId: string;
  /** Short plain words for the audit's `reason`. */
  reason: "already in inbox" | "dismissed";
  detail: string;
}

/** The existing item that keeps an item with `dedupeKey` from being filed, if any. */
export function inboxDedupeHold(
  items: readonly InboxItem[],
  dedupeKey: string,
): InboxDedupeHold | undefined {
  let dismissed: InboxItem | undefined;
  for (const item of items) {
    if (item.dedupeKey !== dedupeKey) continue;
    if (!item.resolvedAt) {
      return {
        itemId: item.id,
        reason: "already in inbox",
        detail: `inbox item ${item.id} for ${dedupeKey} is still open`,
      };
    }
    if (dismissedItem(item)) dismissed = item;
  }
  return dismissed
    ? {
        itemId: dismissed.id,
        reason: "dismissed",
        detail: `inbox item ${dismissed.id} for ${dedupeKey} was dismissed`,
      }
    : undefined;
}

function dismissedItem(item: InboxItem): boolean {
  if (!item.resolvedBy) return true;
  return (
    item.buttons.find((button) => button.id === item.resolvedBy)?.action ===
    "dismiss"
  );
}
