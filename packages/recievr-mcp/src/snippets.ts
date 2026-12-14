/**
 * Working code for each framework: one route that starts a checkout, one that
 * receives webhooks. Non-JavaScript languages carry their own signature check;
 * those functions are kept as separate strings so the tests run them for real.
 */

export const VERIFY_PYTHON = `import hashlib, hmac, json, time

def recievr_verify(raw: bytes, header: str | None, secret: str, tolerance: int = 300) -> dict:
    """Checks a Recievr webhook. Raises ValueError unless the signature is good and fresh."""
    if not header:
        raise ValueError("unsigned")
    t, sigs = None, []
    for part in header.split(","):
        k, _, v = part.strip().partition("=")
        if k == "t" and v.isdigit() and len(v) <= 12:
            t = int(v)
        elif k == "v1" and len(v) == 64 and all(c in "0123456789abcdef" for c in v):
            sigs.append(v)
    if t is None or not sigs:
        raise ValueError("malformed")
    if abs(time.time() - t) > tolerance:
        raise ValueError("stale")
    expected = hmac.new(secret.encode(), str(t).encode() + b"." + raw, hashlib.sha256).hexdigest()
    if not any(hmac.compare_digest(expected, s) for s in sigs):
        raise ValueError("bad signature")
    return json.loads(raw)
`;

export const VERIFY_PHP = `function recievr_verify(string $raw, ?string $header, string $secret, int $tolerance = 300): array
{
    if (!$header) throw new RuntimeException('unsigned');
    $t = null; $sigs = [];
    foreach (explode(',', $header) as $part) {
        [$k, $v] = array_pad(explode('=', trim($part), 2), 2, '');
        if ($k === 't' && preg_match('/^\\d{1,12}$/', $v)) $t = (int) $v;
        elseif ($k === 'v1' && preg_match('/^[0-9a-f]{64}$/', $v)) $sigs[] = $v;
    }
    if ($t === null || !$sigs) throw new RuntimeException('malformed');
    if (abs(time() - $t) > $tolerance) throw new RuntimeException('stale');
    $expected = hash_hmac('sha256', $t . '.' . $raw, $secret);
    foreach ($sigs as $s) {
        if (hash_equals($expected, $s)) return json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    }
    throw new RuntimeException('bad signature');
}
`;

export const VERIFY_RUBY = `require "json"
require "openssl"

def recievr_verify(raw, header, secret, tolerance = 300)
  raise ArgumentError, "unsigned" if header.nil? || header.empty?
  t = nil
  sigs = []
  header.split(",").each do |part|
    k, v = part.strip.split("=", 2)
    if k == "t" && v.to_s.match?(/\\A\\d{1,12}\\z/) then t = v.to_i
    elsif k == "v1" && v.to_s.match?(/\\A[0-9a-f]{64}\\z/) then sigs << v
    end
  end
  raise ArgumentError, "malformed" if t.nil? || sigs.empty?
  raise ArgumentError, "stale" if (Time.now.to_i - t).abs > tolerance
  expected = OpenSSL::HMAC.hexdigest("SHA256", secret, "#{t}.#{raw}")
  raise ArgumentError, "bad signature" unless sigs.any? { |s| OpenSSL.fixed_length_secure_compare(s, expected) }
  JSON.parse(raw)
end
`;

const NEXT = `// npm: copy @recievr/node (one file, no dependencies) into lib/recievr.ts, or depend on it.
// .env (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET

// app/api/checkout/route.ts
import { Recievr } from "@/lib/recievr";
import { orders } from "@/lib/orders"; // your database

const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! });

export async function POST(req: Request) {
  const { orderId } = (await req.json()) as { orderId: string };
  const order = await orders.get(orderId);
  if (!order || order.status === "paid") return Response.json({ error: "nothing to pay" }, { status: 400 });
  // The price comes from your database, never from the browser.
  const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id, idempotencyKey: \`checkout-\${order.id}-\${order.attempt}\` });
  await orders.attachSession(order.id, checkout.id);
  return Response.json({ url: checkout.checkoutUrl });
}

// app/api/recievr/route.ts
import { Recievr, RecievrError } from "@/lib/recievr";
import { orders } from "@/lib/orders";

const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! });
const PAID = new Set(["paid", "converting", "forwarding", "settled"]);

export async function POST(req: Request) {
  const raw = await req.text(); // raw body: verify before parsing
  let event;
  try {
    event = await recievr.webhooks.verify(raw, req.headers.get("recievr-signature"), process.env.RECIEVR_WEBHOOK_SECRET!);
  } catch (err) {
    if (err instanceof RecievrError) return new Response(null, { status: 400 });
    throw err;
  }
  if (await orders.seenEvent(event.id)) return new Response(null, { status: 204 }); // delivered before
  if (event.type === "checkout.session.completed") {
    const session = await recievr.sessions.retrieve(String(event.data.session_id)); // the record is the truth
    if (PAID.has(session.state)) await orders.markPaid(session.reference, session.id);
  }
  await orders.rememberEvent(event.id);
  return new Response(null, { status: 204 });
}
`;

const EXPRESS = `// .env (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET
import express from "express";
import { Recievr, RecievrError } from "./recievr.js"; // @recievr/node, one file
import { orders } from "./orders.js"; // your database

const app = express();
const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY });
const PAID = new Set(["paid", "converting", "forwarding", "settled"]);

// The webhook route needs the raw body, so register it before express.json().
app.post("/api/recievr", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = await recievr.webhooks.verify(req.body, req.headers["recievr-signature"], process.env.RECIEVR_WEBHOOK_SECRET);
  } catch (err) {
    if (err instanceof RecievrError) return res.sendStatus(400);
    throw err;
  }
  if (await orders.seenEvent(event.id)) return res.sendStatus(204);
  if (event.type === "checkout.session.completed") {
    const session = await recievr.sessions.retrieve(String(event.data.session_id));
    if (PAID.has(session.state)) await orders.markPaid(session.reference, session.id);
  }
  await orders.rememberEvent(event.id);
  res.sendStatus(204);
});

app.use(express.json());

app.post("/api/checkout", async (req, res) => {
  const order = await orders.get(req.body.orderId);
  if (!order || order.status === "paid") return res.status(400).json({ error: "nothing to pay" });
  const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id, idempotencyKey: \`checkout-\${order.id}-\${order.attempt}\` });
  await orders.attachSession(order.id, checkout.id);
  res.json({ url: checkout.checkoutUrl });
});
`;

const FASTIFY = `// .env (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET
import Fastify from "fastify";
import { Recievr, RecievrError } from "./recievr.js"; // @recievr/node, one file
import { orders } from "./orders.js"; // your database

const app = Fastify();
const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY });
const PAID = new Set(["paid", "converting", "forwarding", "settled"]);

app.register(async (hooks) => {
  // Keep the raw body for this route only.
  hooks.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));
  hooks.post("/api/recievr", async (req, reply) => {
    let event;
    try {
      event = await recievr.webhooks.verify(req.body, req.headers["recievr-signature"], process.env.RECIEVR_WEBHOOK_SECRET);
    } catch (err) {
      if (err instanceof RecievrError) return reply.code(400).send();
      throw err;
    }
    if (await orders.seenEvent(event.id)) return reply.code(204).send();
    if (event.type === "checkout.session.completed") {
      const session = await recievr.sessions.retrieve(String(event.data.session_id));
      if (PAID.has(session.state)) await orders.markPaid(session.reference, session.id);
    }
    await orders.rememberEvent(event.id);
    return reply.code(204).send();
  });
});

app.post("/api/checkout", async (req, reply) => {
  const order = await orders.get(req.body.orderId);
  if (!order || order.status === "paid") return reply.code(400).send({ error: "nothing to pay" });
  const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id, idempotencyKey: \`checkout-\${order.id}-\${order.attempt}\` });
  await orders.attachSession(order.id, checkout.id);
  return { url: checkout.checkoutUrl };
});
`;

const PY_CLIENT = `import os, requests

RECIEVR_URL = os.environ.get("RECIEVR_URL", "https://pay.recievr.com")
API_KEY = os.environ["RECIEVR_API_KEY"]
WEBHOOK_SECRET = os.environ["RECIEVR_WEBHOOK_SECRET"]
PAID = {"paid", "converting", "forwarding", "settled"}

def recievr(method: str, path: str, body: dict | None = None, idempotency_key: str | None = None) -> dict:
    headers = {"Authorization": f"Bearer {API_KEY}", "Accept": "application/json"}
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    r = requests.request(method, RECIEVR_URL + path, json=body, headers=headers, timeout=15, allow_redirects=False)
    r.raise_for_status()
    return r.json()
`;

const FLASK = `# pip install flask requests
# environment (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET
${VERIFY_PYTHON}
${PY_CLIENT}
from flask import Flask, request, jsonify
from orders import orders  # your database

app = Flask(__name__)

@app.post("/api/checkout")
def start_checkout():
    order = orders.get(request.json["orderId"])
    if not order or order.status == "paid":
        return jsonify(error="nothing to pay"), 400
    # The price comes from your database, never from the browser.
    c = recievr("POST", "/v1/sessions", {"amount_cents": order.total_cents, "reference": order.id}, f"checkout-{order.id}-{order.attempt}")
    orders.attach_session(order.id, c["id"])
    return jsonify(url=c["checkout_url"])

@app.post("/api/recievr")
def webhook():
    try:
        event = recievr_verify(request.get_data(), request.headers.get("recievr-signature"), WEBHOOK_SECRET)
    except ValueError:
        return "", 400
    if orders.seen_event(event["id"]):
        return "", 204
    if event["type"] == "checkout.session.completed":
        s = recievr("GET", f"/v1/sessions/{event['data']['session_id']}")
        if s["state"] in PAID:
            orders.mark_paid(s["reference"], s["id"])
    orders.remember_event(event["id"])
    return "", 204
`;

const DJANGO = `# pip install requests
# settings / environment (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET
# views.py
${VERIFY_PYTHON}
${PY_CLIENT}
import json
from django.db import transaction
from django.http import HttpResponse, JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST
from .models import Order, HandledEvent  # your models

@require_POST
def start_checkout(request):
    order = Order.objects.filter(id=json.loads(request.body)["orderId"], status="unpaid").first()
    if not order:
        return JsonResponse({"error": "nothing to pay"}, status=400)
    c = recievr("POST", "/v1/sessions", {"amount_cents": order.total_cents, "reference": str(order.id)}, f"checkout-{order.id}-{order.attempt}")
    order.recievr_session_id = c["id"]
    order.save(update_fields=["recievr_session_id"])
    return JsonResponse({"url": c["checkout_url"]})

@csrf_exempt  # the signature check replaces the CSRF token here
@require_POST
def webhook(request):
    try:
        event = recievr_verify(request.body, request.headers.get("recievr-signature"), WEBHOOK_SECRET)
    except ValueError:
        return HttpResponse(status=400)
    if HandledEvent.objects.filter(id=event["id"]).exists():
        return HttpResponse(status=204)  # delivered before
    s = None
    if event["type"] == "checkout.session.completed":
        s = recievr("GET", f"/v1/sessions/{event['data']['session_id']}")  # the record is the truth
    # Record the event and the order change together: if this fails, the retry runs it again.
    with transaction.atomic():
        _, created = HandledEvent.objects.get_or_create(id=event["id"])
        if created and s and s["state"] in PAID:
            Order.objects.filter(id=s["reference"], status="unpaid").update(status="paid")
    return HttpResponse(status=204)
`;

const PHP = `<?php
// Laravel or plain PHP. Environment (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET

${VERIFY_PHP}
function recievr(string $method, string $path, ?array $body = null, ?string $idempotencyKey = null): array
{
    $headers = ['Authorization: Bearer ' . getenv('RECIEVR_API_KEY'), 'Accept: application/json', 'Content-Type: application/json'];
    if ($idempotencyKey) $headers[] = 'Idempotency-Key: ' . $idempotencyKey;
    $ch = curl_init((getenv('RECIEVR_URL') ?: 'https://pay.recievr.com') . $path);
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 15,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_POSTFIELDS => $body === null ? null : json_encode($body),
    ]);
    $out = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    if ($out === false || $status >= 300) throw new RuntimeException("Recievr answered $status");
    return json_decode($out, true, 512, JSON_THROW_ON_ERROR);
}

// POST /api/checkout
function start_checkout(array $order): array
{
    // The price comes from your database, never from the browser.
    $c = recievr('POST', '/v1/sessions', ['amount_cents' => $order['total_cents'], 'reference' => $order['id']], "checkout-{$order['id']}-{$order['attempt']}");
    save_session_id($order['id'], $c['id']); // your database
    return ['url' => $c['checkout_url']];
}

// POST /api/recievr  (in Laravel, exclude this route from CSRF checks)
function recievr_webhook(): void
{
    $raw = file_get_contents('php://input'); // raw body: verify before parsing
    try {
        $event = recievr_verify($raw, $_SERVER['HTTP_RECIEVR_SIGNATURE'] ?? null, getenv('RECIEVR_WEBHOOK_SECRET'));
    } catch (RuntimeException $e) {
        http_response_code(400);
        return;
    }
    if (event_seen($event['id'])) { http_response_code(204); return; } // delivered before (your database)
    $s = null;
    if ($event['type'] === 'checkout.session.completed') {
        $s = recievr('GET', '/v1/sessions/' . rawurlencode($event['data']['session_id'])); // the record is the truth
    }
    // In one database transaction: record the event id (unique) and mark the order paid,
    // so a failure here is retried rather than skipped.
    record_event_and_maybe_mark_paid($event['id'], $s && in_array($s['state'], ['paid', 'converting', 'forwarding', 'settled'], true) ? $s : null);
    http_response_code(204);
}
`;

const RAILS = `# Environment (server only): RECIEVR_API_KEY, RECIEVR_WEBHOOK_SECRET
# lib/recievr.rb
${VERIFY_RUBY}
require "net/http"

PAID = %w[paid converting forwarding settled].freeze

def recievr(method, path, body = nil, idempotency_key = nil)
  uri = URI(ENV.fetch("RECIEVR_URL", "https://pay.recievr.com") + path)
  req = (method == "POST" ? Net::HTTP::Post : Net::HTTP::Get).new(uri)
  req["Authorization"] = "Bearer #{ENV.fetch('RECIEVR_API_KEY')}"
  req["Accept"] = "application/json"
  req["Idempotency-Key"] = idempotency_key if idempotency_key
  if body
    req["Content-Type"] = "application/json"
    req.body = body.to_json
  end
  res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", read_timeout: 15) { |h| h.request(req) }
  raise "Recievr answered #{res.code}" unless res.is_a?(Net::HTTPSuccess)
  JSON.parse(res.body)
end

# app/controllers/payments_controller.rb
class PaymentsController < ApplicationController
  skip_forgery_protection only: :webhook # the signature check replaces the CSRF token here

  def checkout
    order = Order.find_by!(id: params[:orderId], status: "unpaid")
    # The price comes from your database, never from the browser.
    c = recievr("POST", "/v1/sessions", { amount_cents: order.total_cents, reference: order.id.to_s }, "checkout-#{order.id}-#{order.attempt}")
    order.update!(recievr_session_id: c["id"])
    render json: { url: c["checkout_url"] }
  end

  def webhook
    event = recievr_verify(request.raw_post, request.headers["recievr-signature"], ENV.fetch("RECIEVR_WEBHOOK_SECRET"))
    return head(:no_content) if HandledEvent.exists?(id: event["id"]) # delivered before
    s = nil
    if event["type"] == "checkout.session.completed"
      s = recievr("GET", "/v1/sessions/#{ERB::Util.url_encode(event['data']['session_id'])}") # the record is the truth
    end
    # Record the event and the order change together: if this fails, the retry runs it again.
    ActiveRecord::Base.transaction do
      HandledEvent.create!(id: event["id"])
      Order.where(id: s["reference"], status: "unpaid").update_all(status: "paid") if s && PAID.include?(s["state"])
    end
    head :no_content
  rescue ActiveRecord::RecordNotUnique
    head :no_content
  rescue ArgumentError
    head :bad_request
  end
end
`;

export const FRAMEWORKS = {
  next: { label: "Next.js (app router), or any Web-standard runtime", code: NEXT, lang: "ts" },
  express: { label: "Express", code: EXPRESS, lang: "js" },
  fastify: { label: "Fastify", code: FASTIFY, lang: "js" },
  flask: { label: "Flask", code: FLASK, lang: "python" },
  django: { label: "Django", code: DJANGO, lang: "python" },
  php: { label: "PHP or Laravel", code: PHP, lang: "php" },
  rails: { label: "Ruby on Rails", code: RAILS, lang: "ruby" },
} as const;

export type Framework = keyof typeof FRAMEWORKS;
export const FRAMEWORK_NAMES = Object.keys(FRAMEWORKS) as Framework[];
