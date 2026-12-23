<?php
/**
 * The checkout option. Placing an order makes a Recievr checkout and sends the customer to it.
 * An order is marked paid only by a signed "paid in full" update, and only after asking Recievr's
 * API that the checkout really is paid, for this order and for this amount. Coming back from the
 * checkout page proves nothing and changes nothing.
 */

if (!defined('ABSPATH')) {
    exit;
}

class Recievr_Gateway extends WC_Payment_Gateway
{
    public function __construct()
    {
        $this->id = 'recievr';
        $this->method_title = 'Recievr';
        $this->method_description = 'Crypto payments. Customers pay in the coin they choose; you receive dollar stablecoins in your own wallet.';
        $this->has_fields = false;
        $this->supports = ['products'];
        $this->init_form_fields();
        $this->init_settings();
        $this->title = $this->get_option('title', 'Pay with crypto');
        $this->description = $this->get_option('description', 'Pay with the coin and network you prefer.');
        add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
    }

    public function init_form_fields(): void
    {
        $this->form_fields = [
            'enabled' => ['title' => 'Turn on', 'type' => 'checkbox', 'label' => 'Offer crypto payments at checkout', 'default' => 'no'],
            'title' => ['title' => 'Name at checkout', 'type' => 'text', 'default' => 'Pay with crypto'],
            'description' => ['title' => 'Line under the name', 'type' => 'text', 'default' => 'Pay with the coin and network you prefer.'],
            'api_key' => ['title' => 'Secret key', 'type' => 'password', 'description' => 'From your project in the Recievr dashboard, under Developers. A limited key that can only create and read checkouts is enough.'],
            'webhook_secret' => ['title' => 'Webhook signing secret', 'type' => 'password', 'description' => 'Set your project\'s webhook address to ' . esc_html(rest_url('recievr/v1/webhook')) . ' and paste its signing secret here.'],
            'api_base' => ['title' => 'API address', 'type' => 'text', 'default' => 'https://pay.recievr.com', 'description' => 'Leave as it is unless Recievr support tells you otherwise.'],
        ];
    }

    public function is_available(): bool
    {
        return parent::is_available() && $this->get_option('api_key') !== '' && get_woocommerce_currency() === 'USD';
    }

    /** @return array{result: string, redirect?: string} */
    public function process_payment($order_id): array
    {
        $order = wc_get_order($order_id);
        if (!$order) {
            return ['result' => 'failure'];
        }
        if ($order->get_currency() !== 'USD') {
            wc_add_notice('Crypto payments take prices in US dollars only.', 'error');
            return ['result' => 'failure'];
        }
        $cents = (int) round(((float) $order->get_total()) * 100);
        $reference = 'wc-' . $order->get_id();
        $customer = array_filter([
            'id' => $order->get_customer_id() ? 'wc-customer-' . $order->get_customer_id() : null,
            'email' => $order->get_billing_email() ?: null,
            'name' => trim($order->get_billing_first_name() . ' ' . $order->get_billing_last_name()) ?: null,
        ]);
        // Same order and amount, same checkout: a double click or a retried request can't make two.
        $idem = $reference . '-' . substr(hash('sha256', $order->get_order_key() . ':' . $cents), 0, 16);
        $res = $this->api('POST', '/v1/sessions', ['amount_cents' => $cents, 'reference' => $reference] + ($customer ? ['customer' => $customer] : []), $idem);
        if (!is_array($res) || empty($res['id']) || empty($res['checkout_url'])) {
            wc_add_notice('Crypto payments aren\'t available right now. Please try again or choose another way to pay.', 'error');
            return ['result' => 'failure'];
        }
        $order->update_meta_data('_recievr_session', (string) $res['id']);
        $order->update_meta_data('_recievr_amount_cents', $cents);
        $order->update_status('pending', 'Waiting for the crypto payment.');
        $order->save();
        return ['result' => 'success', 'redirect' => (string) $res['checkout_url']];
    }

    /** @param array<string, mixed> $event A verified update. */
    public function handle_event(array $event): void
    {
        $data = is_array($event['data'] ?? null) ? $event['data'] : [];
        // Samples from the dashboard carry made-up ids and are never acted on.
        if (!empty($data['sample']) || empty($data['session_id']) || empty($data['reference'])) {
            return;
        }
        $order = $this->order_for((string) $data['reference'], (string) $data['session_id']);
        if (!$order) {
            return;
        }
        switch ($event['type']) {
            case 'checkout.session.completed':
                if ($order->is_paid()) {
                    return;
                }
                // Ask the API too: the order is paid only if Recievr says this checkout is paid, for this amount.
                $s = $this->api('GET', '/v1/sessions/' . rawurlencode((string) $data['session_id']));
                $expected = (int) $order->get_meta('_recievr_amount_cents');
                if (!is_array($s) || ($s['state'] ?? '') !== 'settled' || ($s['reference'] ?? '') !== $data['reference'] || (int) ($s['amount_cents'] ?? 0) !== $expected) {
                    $order->add_order_note('A paid update arrived but Recievr did not confirm it for this order and amount. Not marked paid.');
                    return;
                }
                $order->payment_complete((string) $data['session_id']);
                $order->add_order_note('Paid in crypto. Recievr payment ' . esc_html((string) $data['session_id']) . (!empty($data['tx_hash']) ? ', transaction ' . esc_html((string) $data['tx_hash']) : '') . '.');
                return;
            case 'checkout.session.payment_detected':
                $order->add_order_note('Payment seen on the network, waiting for it to be final.');
                return;
            case 'checkout.session.underpaid':
                $order->update_status('on-hold', 'The customer paid less than the total. Recievr shows how much is missing.');
                return;
            case 'checkout.session.held':
                $order->update_status('on-hold', 'The payment is held for review. Don\'t ship until it is released.');
                return;
            case 'checkout.session.expired':
                if (!$order->is_paid()) {
                    $order->update_status('cancelled', 'The crypto checkout ran out of time with nothing paid.');
                }
                return;
            case 'checkout.session.refunded':
                $order->add_order_note('Refund of $' . number_format(((int) ($data['refund_cents'] ?? 0)) / 100, 2) . ' confirmed on the network.');
                return;
        }
    }

    /** The order this checkout was made for: the reference names it, and the stored checkout id must match. */
    private function order_for(string $reference, string $session_id): ?WC_Order
    {
        if (!preg_match('/^wc-(\d+)$/', $reference, $m)) {
            return null;
        }
        $order = wc_get_order((int) $m[1]);
        return $order && hash_equals((string) $order->get_meta('_recievr_session'), $session_id) ? $order : null;
    }

    /** @return array<string, mixed>|null */
    private function api(string $method, string $path, ?array $body = null, ?string $idempotency_key = null): ?array
    {
        $headers = ['Authorization' => 'Bearer ' . $this->get_option('api_key'), 'Content-Type' => 'application/json'];
        if ($idempotency_key !== null) {
            $headers['Idempotency-Key'] = $idempotency_key;
        }
        $res = wp_remote_request(rtrim((string) $this->get_option('api_base', 'https://pay.recievr.com'), '/') . $path, [
            'method' => $method,
            'headers' => $headers,
            'body' => $body !== null ? wp_json_encode($body) : null,
            'timeout' => 20,
        ]);
        if (is_wp_error($res)) {
            return null;
        }
        $code = (int) wp_remote_retrieve_response_code($res);
        $json = json_decode((string) wp_remote_retrieve_body($res), true);
        return $code >= 200 && $code < 300 && is_array($json) ? $json : null;
    }
}
