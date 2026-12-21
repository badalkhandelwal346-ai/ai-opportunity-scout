import dns from 'node:dns';
import net from 'node:net';
import { AppError } from '../utils/appError.js';

export type DnsLookupAddress = {
  address: string;
  family: 4 | 6;
};

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

export interface DestinationValidationOptions {
  allowHttp?: boolean;
  allowedHosts?: readonly string[];
  allowedPorts?: readonly string[];
}

export interface ValidatedDestination {
  url: URL;
  hostname: string;
  port: number;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
  resolvedAddresses: readonly DnsLookupAddress[];
}

export type SsrfRejectionCode =
  | 'INVALID_REQUEST_URL'
  | 'SSRF_BLOCKED_PROTOCOL'
  | 'SSRF_BLOCKED_HOST'
  | 'SSRF_BLOCKED_IP'
  | 'SSRF_DNS_RESOLUTION_FAILED';

export class SsrfValidationError extends AppError {
  public readonly ssrfCode: SsrfRejectionCode;
  public readonly targetHost: string;

  constructor(options: {
    message: string;
    code: SsrfRejectionCode;
    targetHost: string;
    statusCode?: number;
  }) {
    super(options.message, options.statusCode ?? 403, options.code);
    this.ssrfCode = options.code;
    this.targetHost = options.targetHost;
  }
}

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.aws.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.arpa',
  '.intranet',
  '.corp',
  '.lan',
];

function ipv4ToUint32(ipv4: string): number | null {
  const parts = ipv4.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }

  return value;
}

function makeCidrRange(baseIp: string, prefixLen: number): { network: number; mask: number } {
  const ipInt = ipv4ToUint32(baseIp);
  if (ipInt === null) {
    throw new Error(`Invalid CIDR base IP: ${baseIp}`);
  }
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return {
    network: (ipInt & mask) >>> 0,
    mask,
  };
}

const BLOCKED_IPV4_CIDRS = [
  makeCidrRange('0.0.0.0', 8), // "This" network / unspecified
  makeCidrRange('10.0.0.0', 8), // RFC1918 private
  makeCidrRange('100.64.0.0', 10), // CGNAT + Alibaba cloud metadata (100.100.100.200)
  makeCidrRange('127.0.0.0', 8), // Loopback
  makeCidrRange('169.254.0.0', 16), // Link-local + AWS/GCP/Azure IMDS (169.254.169.254)
  makeCidrRange('172.16.0.0', 12), // RFC1918 private
  makeCidrRange('192.0.0.0', 24), // IETF protocol assignments
  makeCidrRange('192.0.2.0', 24), // TEST-NET-1
  makeCidrRange('192.88.99.0', 24), // Deprecated 6to4 relay anycast
  makeCidrRange('192.168.0.0', 16), // RFC1918 private
  makeCidrRange('198.18.0.0', 15), // Benchmarking
  makeCidrRange('198.51.100.0', 24), // TEST-NET-2
  makeCidrRange('203.0.113.0', 24), // TEST-NET-3
  makeCidrRange('224.0.0.0', 4), // Multicast
  makeCidrRange('240.0.0.0', 4), // Reserved & limited broadcast (255.255.255.255)
];

export function isBlockedIpv4Address(rawIp: string): boolean {
  const ipInt = ipv4ToUint32(rawIp.trim());
  if (ipInt === null) {
    return true;
  }

  return BLOCKED_IPV4_CIDRS.some((cidr) => ((ipInt & cidr.mask) >>> 0) === cidr.network);
}

/**
 * Parses a canonical or compressed IPv6 address (including trailing IPv4 dotted quad) into
 * 8 16-bit hextets. Returns null for malformed addresses or addresses with zone IDs (`%`).
 */
export function parseIpv6ToHextets(rawIp: string): number[] | null {
  const trimmed = rawIp.trim().toLowerCase();
  if (!trimmed || trimmed.includes('%')) {
    return null;
  }

  const doubleColonParts = trimmed.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegment = (segment: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];

    for (let idx = 0; idx < tokens.length; idx += 1) {
      const token = tokens[idx]!;
      if (!token) return null;

      if (token.includes('.')) {
        if (!allowTrailingIpv4 || idx !== tokens.length - 1) {
          return null;
        }
        const ipv4Int = ipv4ToUint32(token);
        if (ipv4Int === null) {
          return null;
        }
        out.push((ipv4Int >>> 16) & 0xffff, ipv4Int & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) {
          return null;
        }
        out.push(Number.parseInt(token, 16));
      }
    }

    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegment(doubleColonParts[0]!, true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSegment(doubleColonParts[0]!, false);
  const right = parseSegment(doubleColonParts[1]!, true);
  if (!left || !right) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function hextetsToIpv4Int(hi: number, lo: number): number {
  return (((hi & 0xffff) << 16) | (lo & 0xffff)) >>> 0;
}

function isIpv4IntBlocked(ipInt: number): boolean {
  return BLOCKED_IPV4_CIDRS.some((cidr) => ((ipInt & cidr.mask) >>> 0) === cidr.network);
}

export function isBlockedIpv6Address(rawIp: string): boolean {
  const hextets = parseIpv6ToHextets(rawIp);
  if (!hextets) {
    return true;
  }

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unspecified ::/128 or Loopback ::1/128
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 -> inspect embedded IPv4
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isIpv4IntBlocked(hextetsToIpv4Int(h6, h7));
  }

  // Deprecated IPv4-compatible ::/96 -> inspect embedded IPv4
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isIpv4IntBlocked(hextetsToIpv4Int(h6, h7));
  }

  // NAT64 well-known & local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) {
    return true;
  }

  // Discard prefix 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
  if (h0 === 0x2001 && (h1 === 0 || (h1 === 0x0002 && h2 === 0) || h1 === 0x0db8)) {
    return true;
  }

  // Deprecated 6to4 2002::/16 (tunnels IPv4 in h1..h2)
  if (h0 === 0x2002) {
    return true;
  }

  // Unique Local Addresses fc00::/7 (includes AWS IPv6 IMDS fd00:ec2::254)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-local fe80::/10
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // Deprecated site-local fec0::/10
  if ((h0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * Fail-closed check blocking non-public IPv4 and IPv6 addresses (including IPv4-mapped IPv6).
 */
export function isDisallowedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '');
  if (!cleaned || cleaned.includes('%')) {
    return true;
  }

  const version = net.isIP(cleaned);
  if (version === 4) {
    return isBlockedIpv4Address(cleaned);
  }
  if (version === 6) {
    return isBlockedIpv6Address(cleaned);
  }

  return true;
}

export function normalizeHostnameForSsrf(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHostnameForSsrf(hostname);
  if (!normalized) {
    return true;
  }

  if (BLOCKED_EXACT_HOSTNAMES.has(normalized)) {
    return true;
  }

  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return true;
    }
  }

  return false;
}

/**
 * Validates URL syntax, protocol, embedded credentials, allowed port, allowed host list,
 * blocked internal/metadata hostnames, and literal disallowed IP addresses.
 */
export function validateExternalUrlPolicy(
  rawUrl: string,
  options: DestinationValidationOptions = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfValidationError({
      message: 'Target request URL is invalid.',
      code: 'INVALID_REQUEST_URL',
      targetHost: 'unknown',
      statusCode: 400,
    });
  }

  const normalizedHost = normalizeHostnameForSsrf(parsed.hostname) || 'unknown';

  const allowedProtocols = options.allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new SsrfValidationError({
      message: options.allowHttp
        ? `Target URL protocol "${parsed.protocol}" is not permitted.`
        : `Target URL to ${normalizedHost} must use HTTPS.`,
      code: 'SSRF_BLOCKED_PROTOCOL',
      targetHost: normalizedHost,
      statusCode: 400,
    });
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError({
      message: `Target URL to ${normalizedHost} must not contain embedded credentials.`,
      code: 'INVALID_REQUEST_URL',
      targetHost: normalizedHost,
      statusCode: 400,
    });
  }

  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const effectivePort = parsed.port || defaultPort;
  const allowedPorts = options.allowedPorts ?? [defaultPort];
  if (!allowedPorts.includes(effectivePort)) {
    throw new SsrfValidationError({
      message: `Target port ${effectivePort} on ${normalizedHost} is not allowed.`,
      code: 'SSRF_BLOCKED_HOST',
      targetHost: normalizedHost,
      statusCode: 403,
    });
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const normalizedAllowlist = new Set(
      options.allowedHosts.map((host) => normalizeHostnameForSsrf(host)),
    );
    if (!normalizedAllowlist.has(normalizedHost)) {
      throw new SsrfValidationError({
        message: `Destination host "${normalizedHost}" is not in the approved provider host allowlist.`,
        code: 'SSRF_BLOCKED_HOST',
        targetHost: normalizedHost,
        statusCode: 403,
      });
    }
  }

  if (isBlockedHostname(normalizedHost)) {
    throw new SsrfValidationError({
      message: `Destination host "${normalizedHost}" is blocked by SSRF policy.`,
      code: 'SSRF_BLOCKED_HOST',
      targetHost: normalizedHost,
      statusCode: 403,
    });
  }

  if (net.isIP(normalizedHost) !== 0 && isDisallowedIpAddress(normalizedHost)) {
    throw new SsrfValidationError({
      message: `Destination IP "${normalizedHost}" belongs to a blocked non-public range.`,
      code: 'SSRF_BLOCKED_IP',
      targetHost: normalizedHost,
      statusCode: 403,
    });
  }

  return parsed;
}

export async function defaultDnsLookup(hostname: string): Promise<DnsLookupAddress[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

/**
 * Resolves a destination hostname and validates EVERY returned DNS record against SSRF IP rules,
 * returning the concrete IP address to pin on the socket connection (eliminating DNS rebinding TOCTOU).
 */
export async function resolveAndValidateDestination(
  rawUrl: string,
  options: DestinationValidationOptions & { dnsLookup?: DnsLookupFn } = {},
): Promise<ValidatedDestination> {
  const parsed = validateExternalUrlPolicy(rawUrl, options);
  const hostname = normalizeHostnameForSsrf(parsed.hostname);
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isDisallowedIpAddress(hostname)) {
      throw new SsrfValidationError({
        message: `Destination IP "${hostname}" belongs to a blocked non-public range.`,
        code: 'SSRF_BLOCKED_IP',
        targetHost: hostname,
        statusCode: 403,
      });
    }
    const family: 4 | 6 = ipVersion === 6 ? 6 : 4;
    return {
      url: parsed,
      hostname,
      port,
      pinnedAddress: hostname,
      pinnedFamily: family,
      resolvedAddresses: [{ address: hostname, family }],
    };
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  let records: DnsLookupAddress[];
  try {
    records = await lookupFn(hostname);
  } catch {
    throw new SsrfValidationError({
      message: `DNS resolution failed for "${hostname}"; refusing unverified connection.`,
      code: 'SSRF_DNS_RESOLUTION_FAILED',
      targetHost: hostname,
      statusCode: 502,
    });
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfValidationError({
      message: `DNS resolution returned no addresses for "${hostname}"; refusing unverified connection.`,
      code: 'SSRF_DNS_RESOLUTION_FAILED',
      targetHost: hostname,
      statusCode: 502,
    });
  }

  for (const record of records) {
    if (
      !record ||
      typeof record.address !== 'string' ||
      (record.family !== 4 && record.family !== 6) ||
      isDisallowedIpAddress(record.address)
    ) {
      throw new SsrfValidationError({
        message: `Resolved address for "${hostname}" is blocked by SSRF policy.`,
        code: 'SSRF_BLOCKED_IP',
        targetHost: hostname,
        statusCode: 403,
      });
    }
  }

  const primary = records[0]!;
  return {
    url: parsed,
    hostname,
    port,
    pinnedAddress: primary.address,
    pinnedFamily: primary.family,
    resolvedAddresses: records,
  };
}
