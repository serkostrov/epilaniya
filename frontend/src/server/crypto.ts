import { EncryptJWT, jwtDecrypt } from "jose";

function key(secret: string) {
  if (!/^[a-f0-9]{64}$/i.test(secret))
    throw new Error("FRONTEND_SESSION_SECRET must be a 32-byte hex key");
  return Buffer.from(secret, "hex");
}
export async function seal(
  payload: Record<string, unknown>,
  secret: string,
  audience: string,
  maxAge: number,
) {
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt()
    .setIssuer("epilaniya-frontend")
    .setAudience(audience)
    .setExpirationTime(`${maxAge}s`)
    .encrypt(key(secret));
}
export async function unseal(value: string, secret: string, audience: string) {
  const { payload } = await jwtDecrypt(value, key(secret), {
    issuer: "epilaniya-frontend",
    audience,
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  return payload;
}
