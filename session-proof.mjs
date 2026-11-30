const encoder = new TextEncoder();

export const bytes = (value) => encoder.encode(value);
export function encode(value) {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));
}
export const randomId = (length = 24) => encode(crypto.getRandomValues(new Uint8Array(length)));
export const digest = async (value) => encode(await crypto.subtle.digest("SHA-256", bytes(value)));

export async function proofPayload(origin, route, id, timestamp, nonce, body) {
  return bytes(JSON.stringify(["refills-v1", origin, route, id, timestamp, nonce, await digest(body)]));
}
