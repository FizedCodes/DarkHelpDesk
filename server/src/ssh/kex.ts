import type { KexAlgorithm } from "ssh2";

/** ssh2@2.0.0 offers this PQ KEX first; Win32-OpenSSH 10.4 can hang during handshake. */
export const BLOCKED_KEX_ALGORITHM = "mlkem768x25519-sha256";

/**
 * Default ssh2 KEX preference with the post-quantum hybrid removed.
 * Keep curve25519 first so Win32-OpenSSH still negotiates a modern KEX.
 */
export const SSH_KEX_ALGORITHMS: KexAlgorithm[] = [
  "curve25519-sha256",
  "curve25519-sha256@libssh.org",
  "ecdh-sha2-nistp256",
  "ecdh-sha2-nistp384",
  "ecdh-sha2-nistp521",
  "diffie-hellman-group-exchange-sha256",
  "diffie-hellman-group14-sha256",
  "diffie-hellman-group15-sha512",
  "diffie-hellman-group16-sha512",
  "diffie-hellman-group17-sha512",
  "diffie-hellman-group18-sha512",
];

export function sshKexAlgorithms(): KexAlgorithm[] {
  return SSH_KEX_ALGORITHMS.filter((name) => name !== (BLOCKED_KEX_ALGORITHM as KexAlgorithm));
}
