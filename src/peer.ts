import { readFileSync } from 'node:fs';

/**
 * The user id that owns the other end of a loopback connection, from the kernel's table.
 * tailscaled runs as root, so any other owner is a program on this machine posing as `tailscale serve`.
 */
export function peerUid(peerPort: number, ownPort: number, table = readFileSync('/proc/net/tcp', 'utf8')): number | null {
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
  for (const line of table.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[1]?.endsWith(`:${hex(peerPort)}`) && f[2] === `0100007F:${hex(ownPort)}`) return Number(f[7]);
  }
  return null;
}
