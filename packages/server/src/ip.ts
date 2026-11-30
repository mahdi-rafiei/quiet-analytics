export interface ClientIpOptions {
  /**
   * Header set by your own proxy or load balancer, e.g. `x-forwarded-for`,
   * `cf-connecting-ip` or `fly-client-ip`. Only set it when every request
   * reaches the server through that proxy, or clients can spoof it.
   */
  trustProxyHeader?: string;
  /**
   * For list headers like `x-forwarded-for`: how many trusted proxies append
   * to it. The address is taken that many entries from the right. Default 1.
   */
  proxyHops?: number;
}

/**
 * Returns a reader for the client address: from the trusted header when one
 * is set, otherwise from the socket address the runtime passed in. Throws on
 * bad options, so mistakes fail at startup.
 */
export function clientIpReader(
  options: ClientIpOptions,
): (request: Request, socketIp: string | undefined) => string | undefined {
  const header = options.trustProxyHeader;
  const hops = options.proxyHops ?? 1;
  if (!Number.isInteger(hops) || hops < 1) {
    throw new TypeError('createIngestHandler: proxyHops must be a positive integer');
  }
  if (!header) return (_, socketIp) => socketIp || undefined;
  return (request) => {
    const parts = (request.headers.get(header) ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    // Fewer entries than trusted hops: the header didn't come through all of them.
    const entry = parts[parts.length - hops];
    return entry === undefined ? undefined : headerAddress(entry);
  };
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIPv4(text: string): boolean {
  const match = IPV4.exec(text);
  return !!match && match.slice(1).every((part) => Number(part) <= 255);
}

/**
 * The address in a proxy header entry, without the port some proxies add
 * (`203.0.113.7:40001`, `[2001:db8::1]:443`), or `undefined` if the entry
 * isn't an address. A port changes with every connection, so it must not
 * reach the rate-limit key or the unique hash.
 */
export function headerAddress(entry: string): string | undefined {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(entry);
  if (bracketed) return parseIPv6(bracketed[1] as string) ? bracketed[1] : undefined;
  const v4 = /^([\d.]+)(?::\d{1,5})?$/.exec(entry);
  if (v4) return isIPv4(v4[1] as string) ? v4[1] : undefined;
  return parseIPv6(entry) ? entry : undefined;
}

/**
 * The address the rate limit and daily uniques count by. IPv4 (also IPv4-mapped IPv6) stays as
 * is; IPv6 is cut to its first `prefixLength` bits, because one subscriber
 * usually holds a whole /64 and can use a new address for every request.
 */
export function addressPrefix(ip: string, prefixLength: number): string {
  const groups = ip.includes(':') ? parseIPv6(ip) : undefined;
  if (!groups) return ip;
  const [g6 = 0, g7 = 0] = groups.slice(6);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`;
  }
  const masked = groups.map((g, i) => {
    const bits = Math.min(16, Math.max(0, prefixLength - 16 * i));
    return g & ((0xffff << (16 - bits)) & 0xffff);
  });
  return `${masked.map((g) => g.toString(16)).join(':')}/${prefixLength}`;
}

/** The eight 16-bit groups of an IPv6 address, or `undefined` if it isn't one. */
function parseIPv6(ip: string): number[] | undefined {
  let text = ip.toLowerCase().replace(/%.*$/, '');
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => Number.parseInt(g, 16));
}
