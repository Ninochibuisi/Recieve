/**
 * Code samples for the Developers tab, in several languages, using each language's standard library
 * only. Every one is run for real in test/samples.test.ts: the checkout samples against a local
 * server that checks the request, the signature samples against a signed update.
 */

export const LANGS = ["node", "python", "php", "go", "ruby", "curl"] as const;
export type Lang = (typeof LANGS)[number];
export const LANG_NAMES: Record<Lang, string> = { node: "Node.js", python: "Python", php: "PHP", go: "Go", ruby: "Ruby", curl: "Terminal" };

export type SampleInput = { base: string; keyHint: string; amount: number; reference: string };

/** Makes a checkout and prints its link. The key comes from RECIEVR_API_KEY. */
export function checkoutSample(lang: Lang, i: SampleInput): string {
  const url = `${i.base}/v1/sessions`;
  const body = `{"amount_cents": ${i.amount}, "reference": "${i.reference}"}`;
  switch (lang) {
    case "node":
      return `// RECIEVR_API_KEY=${i.keyHint}
const res = await fetch("${url}", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.RECIEVR_API_KEY}\`,
    "Idempotency-Key": "${i.reference}",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ amount_cents: ${i.amount}, reference: "${i.reference}" }),
});
const checkout = await res.json();
console.log(checkout.checkout_url);`;
    case "python":
      return `# RECIEVR_API_KEY=${i.keyHint}
import json, os, urllib.request

req = urllib.request.Request(
    "${url}",
    data=json.dumps({"amount_cents": ${i.amount}, "reference": "${i.reference}"}).encode(),
    headers={
        "Authorization": "Bearer " + os.environ["RECIEVR_API_KEY"],
        "Idempotency-Key": "${i.reference}",
        "Content-Type": "application/json",
    },
    method="POST",
)
with urllib.request.urlopen(req) as res:
    print(json.load(res)["checkout_url"])`;
    case "php":
      return `<?php
// RECIEVR_API_KEY=${i.keyHint}
$ch = curl_init("${url}");
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => [
        "Authorization: Bearer " . getenv("RECIEVR_API_KEY"),
        "Idempotency-Key: ${i.reference}",
        "Content-Type: application/json",
    ],
    CURLOPT_POSTFIELDS => json_encode(["amount_cents" => ${i.amount}, "reference" => "${i.reference}"]),
]);
$checkout = json_decode(curl_exec($ch), true);
echo $checkout["checkout_url"], "\\n";`;
    case "go":
      return `// RECIEVR_API_KEY=${i.keyHint}
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
)

func main() {
	body, _ := json.Marshal(map[string]any{"amount_cents": ${i.amount}, "reference": "${i.reference}"})
	req, _ := http.NewRequest("POST", "${url}", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+os.Getenv("RECIEVR_API_KEY"))
	req.Header.Set("Idempotency-Key", "${i.reference}")
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	var checkout struct {
		CheckoutURL string \`json:"checkout_url"\`
	}
	json.NewDecoder(res.Body).Decode(&checkout)
	fmt.Println(checkout.CheckoutURL)
}`;
    case "ruby":
      return `# RECIEVR_API_KEY=${i.keyHint}
require "json"
require "net/http"

uri = URI("${url}")
req = Net::HTTP::Post.new(uri)
req["Authorization"] = "Bearer #{ENV.fetch("RECIEVR_API_KEY")}"
req["Idempotency-Key"] = "${i.reference}"
req["Content-Type"] = "application/json"
req.body = { amount_cents: ${i.amount}, reference: "${i.reference}" }.to_json
res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == "https") { |http| http.request(req) }
puts JSON.parse(res.body)["checkout_url"]`;
    case "curl":
      return `curl ${url} \\
  -H "Authorization: Bearer $RECIEVR_API_KEY" \\
  -H "Idempotency-Key: ${i.reference}" \\
  -H "Content-Type: application/json" \\
  -d '${body}'`;
  }
}

/**
 * Checks an update's Recievr-Signature header against the raw body, before anything else reads it:
 * HMAC-SHA256 of "<t>.<body>" with the signing secret, any v1 value may match (there are two for a
 * day after a new secret), and older than 5 minutes is refused. Each sample is a function plus a
 * few lines that read RAW_BODY, SIGNATURE and RECIEVR_WEBHOOK_SECRET from the environment and print
 * the event type, so it can be tried as it is.
 */
export function verifySample(lang: Lang): string {
  switch (lang) {
    case "node":
      return `import { createHmac, timingSafeEqual } from "node:crypto";

// Call with the raw request body, before any JSON parsing.
export function verifyRecievr(rawBody, header, secret, toleranceSeconds = 300) {
  const pairs = (header ?? "").split(",").map((p) => p.trim().split("=", 2));
  const t = Number(pairs.find(([k]) => k === "t")?.[1]);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) throw new Error("stale or unsigned");
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest();
  const ok = pairs.some(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "") && timingSafeEqual(Buffer.from(v, "hex"), expected));
  if (!ok) throw new Error("bad signature");
  return JSON.parse(rawBody);
}

const event = verifyRecievr(process.env.RAW_BODY, process.env.SIGNATURE, process.env.RECIEVR_WEBHOOK_SECRET);
console.log(event.type);`;
    case "python":
      return `import hashlib, hmac, json, os, time

def verify_recievr(raw_body: bytes, header: str, secret: str, tolerance: int = 300) -> dict:
    """Call with the raw request body, before any JSON parsing."""
    pairs = [p.strip().split("=", 1) for p in (header or "").split(",") if "=" in p]
    t = next((v for k, v in pairs if k == "t"), "")
    if not t.isdigit() or abs(time.time() - int(t)) > tolerance:
        raise ValueError("stale or unsigned")
    expected = hmac.new(secret.encode(), t.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    if not any(hmac.compare_digest(v, expected) for k, v in pairs if k == "v1"):
        raise ValueError("bad signature")
    return json.loads(raw_body)

event = verify_recievr(os.environ["RAW_BODY"].encode(), os.environ["SIGNATURE"], os.environ["RECIEVR_WEBHOOK_SECRET"])
print(event["type"])`;
    case "php":
      return `<?php
// Call with the raw request body: file_get_contents("php://input").
function verify_recievr(string $rawBody, string $header, string $secret, int $tolerance = 300): array {
    $t = null;
    $sigs = [];
    foreach (explode(",", $header) as $part) {
        [$k, $v] = array_pad(explode("=", trim($part), 2), 2, "");
        if ($k === "t" && ctype_digit($v)) $t = (int) $v;
        if ($k === "v1") $sigs[] = $v;
    }
    if ($t === null || abs(time() - $t) > $tolerance) throw new RuntimeException("stale or unsigned");
    $expected = hash_hmac("sha256", $t . "." . $rawBody, $secret);
    foreach ($sigs as $sig) {
        if (hash_equals($expected, $sig)) return json_decode($rawBody, true);
    }
    throw new RuntimeException("bad signature");
}

$event = verify_recievr(getenv("RAW_BODY"), getenv("SIGNATURE"), getenv("RECIEVR_WEBHOOK_SECRET"));
echo $event["type"], "\\n";`;
    case "go":
      return `package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"
)

// VerifyRecievr takes the raw request body, before any JSON decoding.
func VerifyRecievr(rawBody []byte, header, secret string) (map[string]any, error) {
	var t int64 = -1
	var sigs []string
	for _, part := range strings.Split(header, ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
		if k == "t" {
			if n, err := strconv.ParseInt(v, 10, 64); err == nil {
				t = n
			}
		} else if k == "v1" {
			sigs = append(sigs, v)
		}
	}
	if t < 0 || math.Abs(float64(time.Now().Unix()-t)) > 300 {
		return nil, errors.New("stale or unsigned")
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(t, 10) + "."))
	mac.Write(rawBody)
	expected := hex.EncodeToString(mac.Sum(nil))
	for _, s := range sigs {
		if hmac.Equal([]byte(s), []byte(expected)) {
			var event map[string]any
			return event, json.Unmarshal(rawBody, &event)
		}
	}
	return nil, errors.New("bad signature")
}

func main() {
	event, err := VerifyRecievr([]byte(os.Getenv("RAW_BODY")), os.Getenv("SIGNATURE"), os.Getenv("RECIEVR_WEBHOOK_SECRET"))
	if err != nil {
		panic(err)
	}
	fmt.Println(event["type"])
}`;
    case "ruby":
      return `require "json"
require "openssl"

# Call with the raw request body: request.raw_post in Rails.
def verify_recievr(raw_body, header, secret, tolerance = 300)
  pairs = header.to_s.split(",").map { |p| p.strip.split("=", 2) }
  t = pairs.find { |k, _| k == "t" }&.last
  raise "stale or unsigned" unless t&.match?(/\\A\\d+\\z/) && (Time.now.to_i - t.to_i).abs <= tolerance
  expected = OpenSSL::HMAC.hexdigest("SHA256", secret, "#{t}.#{raw_body}")
  raise "bad signature" unless pairs.any? { |k, v| k == "v1" && OpenSSL.secure_compare(v, expected) }
  JSON.parse(raw_body)
end

event = verify_recievr(ENV.fetch("RAW_BODY"), ENV.fetch("SIGNATURE"), ENV.fetch("RECIEVR_WEBHOOK_SECRET"))
puts event["type"]`;
    case "curl":
      return `# A terminal can't receive updates. Send a test update from this page instead, or check one by hand:
echo -n "$T.$RAW_BODY" | openssl dgst -sha256 -hmac "$RECIEVR_WEBHOOK_SECRET"`;
  }
}
