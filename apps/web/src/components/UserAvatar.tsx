import React, { useEffect, useState } from "react";
import { userAvatarSrc } from "../lib/registry.js";
import type { AuthUser } from "../lib/types.js";
import "./UserAvatar.css";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? `${parts[0]![0]}${parts[parts.length - 1]![0]}` : (parts[0]?.slice(0, 1) ?? "?");
  return letters.toUpperCase();
}

export function UserAvatar({ user, size = 28 }: {
  user: Pick<AuthUser, "id" | "display_name" | "avatar" | "github">;
  size?: number;
}) {
  const src = userAvatarSrc(user);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [src]);
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.4)) };
  if (src && !failed) {
    return <img className="uav" src={src} alt="" width={size} height={size} style={style} onError={() => setFailed(true)} />;
  }
  return <span className="uav uav--initials" style={style} aria-hidden="true">{initials(user.display_name)}</span>;
}
