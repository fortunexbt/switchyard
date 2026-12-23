// A policy in a link. It stays after the #, so it is never sent to a server.

import { canonicalJson } from "../engine/canonical.ts";
import { Policy } from "../engine/policy.ts";

export function writeLink(policy: Policy): string {
  const bytes = new TextEncoder().encode(canonicalJson(policy.document()));
  const text = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `${location.origin}${location.pathname}#p=${text}`;
}

export function readLink(): Policy | null {
  const text = /^#p=([\w-]+)$/.exec(location.hash)?.[1];
  if (!text) return null;
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
    return new Policy(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}
