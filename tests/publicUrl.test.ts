/**
 * Tests de `assertPublicHttpUrl` / `isNonPublicIp` (anti-SSRF):
 *
 *   - Literales IP rechazados SIN tocar DNS: loopback, RFC1918,
 *     link-local (metadata cloud), CGNAT, benchmark, docs, multicast,
 *     reservados — en IPv4 y IPv6 (incluyendo ::ffff:mapeado y NAT64).
 *   - Formas raras de IPv4 que `new URL` normaliza (decimal, hex, octal,
 *     parcial) — quedan 127.0.0.1 y se rechazan igual.
 *   - Hostnames: `lookup` STUBBED (sin DNS real) — todas las IPs deben
 *     ser públicas; una sola privada rechaza. ENOTFOUND → 400.
 *   - Esquema: sólo http/https.
 */
import { describe, expect, it } from 'vitest';

import { AppError } from '../src/server/lib/errors';
import {
    assertPublicHttpUrl,
    isNonPublicIp,
    type DnsLookupFn,
} from '../src/server/lib/publicUrl';

const PUBLIC_IP = '93.184.216.34'; // example.com real
const lookup =
    (addresses: Array<{ address: string; family: number }>): DnsLookupFn =>
    async () =>
        addresses;

const publicLookup = lookup([{ address: PUBLIC_IP, family: 4 }]);

describe('isNonPublicIp — rangos no públicos', () => {
    it.each([
        '0.0.0.0',
        '10.0.0.5',
        '10.255.255.255',
        '100.64.0.1', // CGNAT
        '100.127.255.255',
        '127.0.0.1',
        '127.53.0.9',
        '169.254.169.254', // metadata cloud
        '172.16.0.1',
        '172.31.255.255',
        '192.0.0.8',
        '192.0.2.10', // TEST-NET-1
        '192.88.99.4',
        '192.168.1.1',
        '198.18.0.5', // benchmark
        '198.51.100.7', // TEST-NET-2
        '203.0.113.9', // TEST-NET-3
        '224.0.0.1', // multicast
        '255.255.255.255',
        '::', // unspecified
        '::1', // loopback
        'fe80::1', // link-local
        'febf::1',
        'fc00::1', // ULA
        'fd00::abcd',
        'ff02::1', // multicast
        '2001:db8::1', // docs
        '2001::5', // Teredo/bench /23
        '100::1', // discard-only /64
        '::ffff:127.0.0.1', // v4 mapeada → evalúa la v4
        '::ffff:10.0.0.1',
        '::ffff:7f00:1', // forma comprimida (hex) del mapeado
        '64:ff9b::7f00:1', // NAT64 con 127.0.0.1 embebida
        '64:ff9b::a00:1', // NAT64 con 10.0.0.1 (0x0a00:0x0001)
    ])('rechaza %s', (addr) => {
        expect(isNonPublicIp(addr)).toBe(true);
    });

    it.each([
        '1.1.1.1',
        '8.8.8.8',
        '93.184.216.34',
        '100.63.255.255', // borde del CGNAT (fuera)
        '172.15.0.1', // borde del /12 (fuera)
        '172.32.0.1',
        '11.0.0.1',
        '2606:4700:4700::1111', // Cloudflare DNS v6
        '::ffff:93b8:d822', // v4 mapeada pública (93.184.216.34)
    ])('permite %s', (addr) => {
        expect(isNonPublicIp(addr)).toBe(false);
    });
});

describe('assertPublicHttpUrl — literales IP (sin DNS)', () => {
    it.each([
        'http://127.0.0.1/x',
        'http://2130706433/x', // decimal → 127.0.0.1
        'http://0x7f000001/x', // hex → 127.0.0.1
        'http://0177.0.0.1/x', // octal → 127.0.0.1
        'http://127.1/x', // parcial → 127.0.0.1
        'http://169.254.169.254/latest/meta-data',
        'http://10.0.0.8/internal',
        'http://[::1]/x',
        'http://[::ffff:127.0.0.1]/x',
        'http://[fe80::1]/x',
    ])('rechaza %s', async (url) => {
        const err = await assertPublicHttpUrl(url, { lookup: publicLookup }).catch(
            (e) => e,
        );
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
    });

    it('localhost lo rechaza vía lookup stubbed a loopback', async () => {
        const err = await assertPublicHttpUrl('http://localhost/x', {
            lookup: lookup([{ address: '127.0.0.1', family: 4 }]),
        }).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
    });
});

describe('assertPublicHttpUrl — hostnames (lookup stubbed)', () => {
    it('host que resuelve a IP privada → rechaza (no basta la forma de la URL)', async () => {
        const err = await assertPublicHttpUrl('http://intranet.evil.example/', {
            lookup: lookup([{ address: '10.0.0.1', family: 4 }]),
        }).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).code).toBe('unsafe_url');
    });

    it('host con varias IPs y UNA privada → rechaza (el OS puede elegirla)', async () => {
        const err = await assertPublicHttpUrl('http://split-horizon.example/', {
            lookup: lookup([
                { address: PUBLIC_IP, family: 4 },
                { address: '192.168.0.10', family: 4 },
            ]),
        }).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
    });

    it('host público → devuelve la URL parseada', async () => {
        const url = await assertPublicHttpUrl(
            'https://elcomercial.com/nota/123',
            { lookup: publicLookup },
        );
        expect(url.hostname).toBe('elcomercial.com');
        expect(url.protocol).toBe('https:');
    });

    it('host que no resuelve → 400 (el fetch iba a fallar igual)', async () => {
        const err = await assertPublicHttpUrl('http://no-existe.invalid/', {
            lookup: async () => {
                throw new Error('ENOTFOUND');
            },
        }).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
    });
});

describe('assertPublicHttpUrl — esquema y forma', () => {
    it.each(['ftp://host/file', 'file:///etc/passwd', 'gopher://x/', 'nota.txt', ''])(
        'rechaza %s',
        async (url) => {
            const err = await assertPublicHttpUrl(url, {
                lookup: publicLookup,
            }).catch((e) => e);
            expect(err).toBeInstanceOf(AppError);
            expect((err as AppError).statusCode).toBe(400);
        },
    );
});
