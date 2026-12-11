import React, { useEffect, useState } from "react";
import { onToast, type ToastMessage } from "../lib/toast.js";

const TOAST_MS = 3200;

export function Toaster() {
  const [messages, setMessages] = useState<ToastMessage[]>([]);
  useEffect(() => onToast((message) => {
    setMessages((current) => [...current, message]);
    window.setTimeout(() => setMessages((current) => current.filter((item) => item.id !== message.id)), TOAST_MS);
  }), []);
  return (
    <div className="k-toasts" role="status" aria-live="polite">
      {messages.map((message) => (
        <div key={message.id} className={`k-toast${message.tone === "error" ? " k-toast--error" : ""}`} role={message.tone === "error" ? "alert" : undefined}>
          {/* Error text comes from formatApiError: headline first, then the next step. */}
          {message.text.split("\n").map((line, index) => (
            <div key={index} className={index === 0 ? undefined : "k-toast__line"}>{line}</div>
          ))}
        </div>
      ))}
    </div>
  );
}
