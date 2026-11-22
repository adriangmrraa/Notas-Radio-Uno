/**
 * publicUrl — validación anti-SSRF para URLs que el SERVER va a fetchear
 * a pedido del usuario (article ingest, vod-download, scraper de búsqueda).
 *
 * Sin esta guardia un `vodUrl`/`url` del tenant puede apuntar a la red
 * interna (localhost, metadata de cloud en 169.254.169.254, RFC1918) y la
 * respuesta termina persistida donde el tenant la lee (transcript_segments,
 * archivos raw) = canal de exfiltración.
 *
 * `assertPublicHttpUrl`:
 *   1. Parsea la URL — `new URL` ya normaliza las formas raras de IPv4
 *      (decimal `2130706433`, hex `0x7f000001`, octal `0177.0.0.1`,
 *      parcial `127.1`) a la notación punteada, y IPv6 entre corchetes.
 *   2. Si el host es un literal IP lo evalúa directo; si es hostname lo
 *      resuelve con `dns.lookup({all:true})` — TODAS las direcciones
 *      tienen que ser públicas (una privada alcanza para rechazar: el OS
 *      puede elegir esa).
 *   3. Rangos no públicos rechazados: loopback, link-local, RFC1918,
 *      CGNAT 100.64/10, benchmark 198.18/15, documentación (192.0.2/24,
 *      198.51.100/24, 203.0.113/24, 2001:db8/32), multicast, reservados
 *      240/4, ULA fc00/7, IPv6 ::1/::/mapeados ::ffff:y NAT64 64:ff9b::
 *      con la v4 embebida evaluada por las mismas reglas, Teredo
 *      2001::/23 y discard 100::/64.
 *
 * `dnsLookup` es inyectable — los tests corren sin red real. Queda la
 * ventana TOCTOU inherente (el DNS puede rebindear entre la validación y
 * el fetch); la mitigación completa requeriría fijar la IP resuelta, lo
 * que rompe TLS/SNI — el redirect-loop de los callers re-valida CADA hop
 * con esta misma función, que es donde el bypass era trivial.
 */
import dns from 'node:dns';
import { isIP } from 'node:net';

import { AppError } from './errors.js';

/** Firma de `dns.promises.lookup(h, {all:true})` — inyectable en tests. */
export type DnsLookupFn = (
    hostname: string,
    options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

const MAX_INT32_U = (v: number) => v >>> 0;
const ipv4Int = (a: number, b: number, c: number, d: number) =>
    MAX_INT32_U((a << 24) | (b << 16) | (c << 8) | d);
const cidrMask = (bits: number) =>
    bits === 0 ? 0 : MAX_INT32_U(0xffffffff << (32 - bits));

/** Prefijos IPv4 no públicos (red en int32, bits de máscara). */
const V4_NON_PUBLIC: ReadonlyArray<readonly [number, number]> = [
    [ipv4Int(0, 0, 0, 0), 8],        // "this network"
    [ipv4Int(10, 0, 0, 0), 8],       // RFC1918
    [ipv4Int(100, 64, 0, 0), 10],    // CGNAT
    [ipv4Int(127, 0, 0, 0), 8],      // loopback
    [ipv4Int(169, 254, 0, 0), 16],   // link-local (metadata cloud)
    [ipv4Int(172, 16, 0, 0), 12],    // RFC1918
    [ipv4Int(192, 0, 0, 0), 24],     // IETF protocol assignments
    [ipv4Int(192, 0, 2, 0), 24],     // TEST-NET-1 (docs)
    [ipv4Int(192, 88, 99, 0), 24],   // 6to4 relay (deprecado)
    [ipv4Int(192, 168, 0, 0), 16],   // RFC1918
    [ipv4Int(198, 18, 0, 0), 15],    // benchmark
    [ipv4Int(198, 51, 100, 0), 24],  // TEST-NET-2 (docs)
    [ipv4Int(203, 0, 113, 0), 24],   // TEST-NET-3 (docs)
    [ipv4Int(224, 0, 0, 0), 4],      // multicast
    [ipv4Int(240, 0, 0, 0), 4],      // reservado / broadcast
];

function isNonPublicIpv4(ip: number): boolean {
    // `&` re-coerce a signed int32 — `>>> 0` lo vuelve unsigned para
    // comparar contra los nets guardados como unsigned.
    return V4_NON_PUBLIC.some(
        ([net, bits]) => (ip & cidrMask(bits)) >>> 0 === net,
    );
}

/**
 * Los 8 grupos de 16 bits de una IPv6, o null si no parsea (fail-closed:
 * el caller rechaza lo que no puede evaluar). Acepta la forma mapeada con
 * v4 punteada al final (`::ffff:127.0.0.1`) convirtiéndola a grupos.
 */
function parseIpv6Groups(addr: string): number[] | null {
    let hex = addr.toLowerCase();
    const v4Match = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hex);
    if (v4Match) {
        const parts = v4Match.slice(1).map(Number);
        if (parts.some((p) => p > 255)) return null;
        const v4 = ipv4Int(parts[0], parts[1], parts[2], parts[3]);
        hex =
            hex.slice(0, v4Match.index) +
            ((v4 >>> 16) & 0xffff).toString(16) +
            ':' +
            (v4 & 0xffff).toString(16);
    }
    const halves = hex.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const tail = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
    const groups: number[] = [];
    for (const g of head) groups.push(parseInt(g, 16));
    // '::' expande los grupos faltantes con ceros.
    const missing = halves.length === 2 ? 8 - head.length - tail.length : 0;
    for (let i = 0; i < missing; i++) groups.push(0);
    for (const g of tail) groups.push(parseInt(g, 16));
    if (
        groups.length !== 8 ||
        groups.some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)
    ) {
        return null;
    }
    return groups;
}

function isNonPublicIpv6(addr: string): boolean {
    const g = parseIpv6Groups(addr);
    if (!g) return true; // fail closed

    const allZero = g.every((x) => x === 0);
    if (allZero) return true; // :: — unspecified
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback

    // ::ffff:a.b.c.d mapeado y NAT64 64:ff9b::/96 → la v4 embebida manda.
    const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
    const nat64 =
        g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if (mapped || nat64) {
        return isNonPublicIpv4(MAX_INT32_U((g[6] << 16) | g[7]));
    }

    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 docs
    if (g[0] === 0x2001 && g[1] <= 0x0001) return true; // 2001::/23 Teredo/bench
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
        return true; // 100::/64 discard-only
    }
    return false;
}

/** true si la dirección literal (v4 o v6) NO es unicast pública global. */
export function isNonPublicIp(address: string): boolean {
    const family = isIP(address);
    if (family === 4) {
        const [a, b, c, d] = address.split('.').map(Number);
        return isNonPublicIpv4(ipv4Int(a, b, c, d));
    }
    if (family === 6) return isNonPublicIpv6(address);
    return true; // no es IP — fail closed
}

export interface AssertPublicUrlDeps {
    lookup?: DnsLookupFn;
}

/**
 * Rechaza con `AppError` (400) cualquier URL que no sea http(s) pública.
 * Devuelve la URL parseada (normalizada por WHATWG) para que el caller la
 * use tal cual. Hosts que no resuelven → 400 igual: el fetch iba a fallar.
 */
export async function assertPublicHttpUrl(
    input: string,
    deps: AssertPublicUrlDeps = {},
): Promise<URL> {
    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new AppError('La URL no es una URL http/https válida', 400);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new AppError('La URL tiene que ser http o https', 400);
    }

    // Hostname: sin corchetes de IPv6 (`new URL` los conserva en .hostname).
    const host = url.hostname.replace(/^\[|\]$/g, '');

    let addresses: Array<{ address: string; family: number }>;
    if (isIP(host)) {
        addresses = [{ address: host, family: isIP(host) }];
    } else {
        const lookup: DnsLookupFn = deps.lookup ?? dns.promises.lookup;
        try {
            addresses = await lookup(host, { all: true });
        } catch {
            throw new AppError(`La URL no resuelve un host público (${host})`, 400);
        }
        if (addresses.length === 0) {
            throw new AppError(`La URL no resuelve un host público (${host})`, 400);
        }
    }

    for (const { address } of addresses) {
        if (isNonPublicIp(address)) {
            throw new AppError(
                'La URL apunta a una dirección interna o reservada',
                400,
                'unsafe_url',
            );
        }
    }
    return url;
}
