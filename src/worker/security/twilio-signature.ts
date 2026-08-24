import { constantTimeEqual } from "./crypto";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function buildTwilioSignature(
  authToken: string,
  exactUrl: string,
  parameters: URLSearchParams,
): Promise<string> {
  let value = exactUrl;
  const keys = [...new Set(parameters.keys())].sort();
  for (const key of keys) {
    const values = parameters.getAll(key).sort();
    for (const parameterValue of values) value += `${key}${parameterValue}`;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToBase64(new Uint8Array(signature));
}

export async function validateTwilioSignature(
  authToken: string,
  exactUrl: string,
  parameters: URLSearchParams,
  suppliedSignature: string,
): Promise<boolean> {
  if (!suppliedSignature) return false;
  return constantTimeEqual(
    suppliedSignature,
    await buildTwilioSignature(authToken, exactUrl, parameters),
  );
}
