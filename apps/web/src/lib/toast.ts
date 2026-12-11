/**
 * Short confirmations named after the action that caused them: a "Deny" button
 * produces a "Denied" toast. Errors say what happened and how to fix it.
 */
export interface ToastMessage {
  id: number;
  text: string;
  tone: "info" | "error";
}

const TOAST_EVENT = "konductor:toast";
let nextId = 1;

export function toast(text: string, tone: ToastMessage["tone"] = "info"): void {
  window.dispatchEvent(new CustomEvent<ToastMessage>(TOAST_EVENT, { detail: { id: nextId++, text, tone } }));
}

export function onToast(listener: (message: ToastMessage) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<ToastMessage>).detail);
  window.addEventListener(TOAST_EVENT, handler);
  return () => window.removeEventListener(TOAST_EVENT, handler);
}
