<?php
/**
 * Checks the Recievr-Signature header on an update: HMAC-SHA256 of "<t>.<raw body>" with the
 * signing secret. Any v1 value may match (two are sent for a day after a new secret), and an
 * update older than five minutes is refused so a captured one can't be replayed.
 */

if (!defined('ABSPATH') && PHP_SAPI !== 'cli') {
    exit;
}

final class Recievr_Signature
{
    public const TOLERANCE_SECONDS = 300;

    /** @return array<string, mixed>|null The event, or null when it isn't a genuine, recent update. */
    public static function verify(string $raw_body, string $header, string $secret, ?int $now = null): ?array
    {
        if ($secret === '' || $header === '') {
            return null;
        }
        $t = null;
        $sigs = [];
        foreach (explode(',', $header) as $part) {
            $kv = explode('=', trim($part), 2);
            if (count($kv) !== 2) {
                continue;
            }
            if ($kv[0] === 't' && ctype_digit($kv[1])) {
                $t = (int) $kv[1];
            } elseif ($kv[0] === 'v1' && preg_match('/^[0-9a-f]{64}$/', $kv[1])) {
                $sigs[] = $kv[1];
            }
        }
        $now = $now ?? time();
        if ($t === null || abs($now - $t) > self::TOLERANCE_SECONDS || !$sigs) {
            return null;
        }
        $expected = hash_hmac('sha256', $t . '.' . $raw_body, $secret);
        foreach ($sigs as $sig) {
            if (hash_equals($expected, $sig)) {
                $event = json_decode($raw_body, true);
                return is_array($event) && isset($event['id'], $event['type']) ? $event : null;
            }
        }
        return null;
    }
}
