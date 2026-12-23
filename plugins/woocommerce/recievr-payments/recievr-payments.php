<?php
/**
 * Plugin Name: Recievr Payments
 * Description: Take crypto payments at checkout. Customers pay with the coin and network they choose; you receive dollar stablecoins in your own wallet.
 * Version: 0.1.0
 * Requires at least: 6.2
 * Requires PHP: 7.4
 * WC requires at least: 7.0
 * License: GPL-2.0-or-later
 * Text Domain: recievr-payments
 */

if (!defined('ABSPATH')) {
    exit;
}

require_once __DIR__ . '/includes/class-recievr-signature.php';

add_action('plugins_loaded', 'recievr_payments_init');
add_action('rest_api_init', 'recievr_payments_routes');

function recievr_payments_init(): void
{
    if (!class_exists('WC_Payment_Gateway')) {
        return;
    }
    require_once __DIR__ . '/includes/class-recievr-gateway.php';
    add_filter('woocommerce_payment_gateways', static function (array $gateways): array {
        $gateways[] = 'Recievr_Gateway';
        return $gateways;
    });
}

/** Updates from Recievr arrive here: https://your-store/wp-json/recievr/v1/webhook */
function recievr_payments_routes(): void
{
    register_rest_route('recievr/v1', '/webhook', [
        'methods' => 'POST',
        // Anyone may call it; only a correctly signed, recent update is acted on.
        'permission_callback' => '__return_true',
        'callback' => 'recievr_payments_webhook',
    ]);
}

function recievr_payments_webhook(WP_REST_Request $request): WP_REST_Response
{
    if (!class_exists('Recievr_Gateway')) {
        return new WP_REST_Response(['error' => 'not ready'], 503);
    }
    $gateway = new Recievr_Gateway();
    $event = Recievr_Signature::verify((string) $request->get_body(), (string) $request->get_header('recievr-signature'), (string) $gateway->get_option('webhook_secret'));
    if ($event === null) {
        return new WP_REST_Response(['error' => 'bad signature'], 401);
    }
    $gateway->handle_event($event);
    // Always 200 for a genuine update, so Recievr doesn't keep retrying one this store can't use.
    return new WP_REST_Response(['ok' => true], 200);
}
