const CARD_HASH_PREFIX = "#board-card-"

export function boardCardAnchorId(cardId: string): string {
  return `${CARD_HASH_PREFIX.slice(1)}${cardId}`
}

export function boardCardPath(slug: string, cardId: string): string {
  return `/boards/${encodeURIComponent(slug)}#${boardCardAnchorId(cardId)}`
}

export function boardCardIdFromHash(hash: string): string | null {
  return hash.startsWith(CARD_HASH_PREFIX) && hash.length > CARD_HASH_PREFIX.length
    ? hash.slice(CARD_HASH_PREFIX.length)
    : null
}