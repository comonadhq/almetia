type TelegramLinkListener = (linked: boolean) => void;

const listeners = new Set<TelegramLinkListener>();

export function notifyTelegramLinkChange(linked: boolean): void {
  for (const listener of listeners) {
    listener(linked);
  }
}

export function subscribeTelegramLinkChange(
  listener: TelegramLinkListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
