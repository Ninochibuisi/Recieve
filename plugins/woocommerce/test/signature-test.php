<?php
// php plugins/woocommerce/test/signature-test.php
require __DIR__ . '/../recievr-payments/includes/class-recievr-signature.php';
$body = '{"id":"evt_1","type":"checkout.session.completed","data":{"session_id":"sess_x","reference":"wc-12"}}';
$now = 1_800_000_000;
$sign = fn(string $s, string $b, int $t) => "t=$t,v1=" . hash_hmac('sha256', "$t.$b", $s);
$fail = 0;
$check = function (bool $ok, string $what) use (&$fail) { echo ($ok ? "ok   " : "FAIL ") . $what . "\n"; if (!$ok) $fail++; };
$check(Recievr_Signature::verify($body, $sign('whsec_a', $body, $now), 'whsec_a', $now)['type'] === 'checkout.session.completed', 'a genuine update');
$both = $sign('whsec_new', $body, $now) . ',v1=' . explode(',v1=', $sign('whsec_old', $body, $now))[1];
$check(Recievr_Signature::verify($body, $both, 'whsec_old', $now) !== null, 'either secret for a day after a change');
$check(Recievr_Signature::verify(str_replace('wc-12', 'wc-13', $body), $sign('whsec_a', $body, $now), 'whsec_a', $now) === null, 'a changed body is refused');
$check(Recievr_Signature::verify($body, $sign('whsec_a', $body, $now - 301), 'whsec_a', $now) === null, 'an old update is refused');
$check(Recievr_Signature::verify($body, $sign('whsec_b', $body, $now), 'whsec_a', $now) === null, 'the wrong secret is refused');
$check(Recievr_Signature::verify($body, '', 'whsec_a', $now) === null, 'no header is refused');
$check(Recievr_Signature::verify($body, $sign('', $body, $now), '', $now) === null, 'no secret set refuses everything');
exit($fail ? 1 : 0);
