# Recievr Payments for WooCommerce

Adds "Pay with crypto" to a WooCommerce checkout. Customers pick a coin and network on the Recievr
checkout page; the money arrives in your project's payout wallet as a dollar stablecoin.

## Install

1. Zip the `recievr-payments` folder and upload it under Plugins, Add New, Upload Plugin. Turn it on.
2. In the Recievr dashboard, open your project, then Developers:
   - Make a **limited key** that can **create checkouts** and **read checkouts**.
   - Set the webhook address to `https://your-store.example/wp-json/recievr/v1/webhook`.
   - Copy the **webhook signing secret** (make a new one there if you don't have it).
3. In WooCommerce, Settings, Payments, Recievr: paste the key and the signing secret, and turn it on.
4. Try it with a test key (`rcsk_test_…` or `rcrk_test_…`) first. The store's currency must be US dollars.

## How an order gets paid

- Placing an order makes a Recievr checkout for the order total and sends the customer to it.
- The order is marked paid only when a **signed** "paid in full" update arrives **and** the API
  confirms that checkout is paid, for that order and that exact amount. Returning from the checkout
  page changes nothing.
- Paid too little or held for review puts the order on hold. Ran out of time cancels it.
- Samples sent from the dashboard are ignored.

Run the signature checks with `php plugins/woocommerce/test/signature-test.php`.
