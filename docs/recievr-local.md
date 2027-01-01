# Paying with local money

A customer with no crypto and no card sends a bank or mobile transfer to a **payment partner** in their country. The
partner's dollars, locked in a contract beforehand, go to the business. Recievr matches the two and watches; it holds
nothing and can move nothing.

It is built to run in any country: rates are exact in any currency, names are matched across scripts and naming habits,
and each country lists its own instant transfers (`packages/recievr-local/src/countries.ts`, all closed).

Use it when the business wants dollars or the customer is in another country. A local sale to a local seller who wants
local money is cheaper through a licensed local payment company, and shouldn't touch this.

## Who can do what

| Who | Can | Can't |
| --- | --- | --- |
| Partner's wallet | Deposit, withdraw what isn't reserved, set the working key and its limits, confirm an order | Withdraw reserved dollars |
| Partner's working key (their app) | Sign an exact order; sign that the transfer arrived | Withdraw, or pass the order and day limits the wallet set |
| Recievr's desk key | Mark an order "the customer says they paid" | Open, pay or cancel an order, or decide one |
| Resolver (a Safe, never the desk) | For a marked order the partner hasn't confirmed in 30 minutes: pay the business, or return it to the partner. Replace the desk key | Send money anywhere else, or touch an unmarked order |
| Anyone | Send in a signed order or confirmation, release an order nobody paid, sweep fees to the treasury | |

No owner, upgrade or pause. If the desk and resolver both vanish, a marked order returns to the partner after 30 days.

## One order

1. `quote`: the best partner's price. Nobody is offered without a market rate from independent sources, or when their rate is more than 3% above it (each country sets this) or 3% below.
2. `start`: the partner's app signs the exact order: business, dollars, local amount, account, code, time. The signature is checked, then sent to the contract, which sets aside the dollars plus 5%.
3. The customer sees the account **only after** two providers show the dollars locked, and never pays more than the price they agreed to.
4. `iPaid`: the customer says they sent it. This pays nobody. It stops the dollars going back.
5. `arrived`: the partner's bank message, or the partner typing in what they see. Code or exact sum, currency, amount and the sender's name are checked. Then the partner's app signs, and the contract pays the business 99% and Recievr 1%.
6. Not paid in time: released to the partner. Not confirmed, wrong name, too little, unclear: held for a person.

The contract emits the same `Paid` event as the router, so a checkout can recognise it with the checks it already has.

## Over HTTP

`services/recievr-api/src/local.ts`. The routes exist only when the server is given a `LocalService`, and `main.ts` never builds one, so no setting can turn this on yet.

| Customer's checkout | |
| --- | --- |
| `GET /v1/checkout/local/price?country=BR` | The price now |
| `POST /v1/checkout/local` | Take it, at no more than `agreed` |
| `GET /v1/checkout/local` | Where it stands, and where to pay once the dollars are locked |
| `POST /v1/checkout/local/sent` | "I've sent it" |

| Partner's app (its own key, `rclp_...`) | |
| --- | --- |
| `GET /v1/partner/asks`, `POST /v1/partner/asks/:id` | Questions to sign, and the answer |
| `POST /v1/partner/rate` | Their price |
| `GET /v1/partner/orders`, `POST /v1/partner/arrivals` | Open payments, and money that arrived |

- **The partner app is `apps/recievr-partner`.** It reads the contract's address from `config.json` on its own host, never from our server. Serve it from its own name, with `frame-ancestors 'none'`, from a host our API servers can't write to.
- **Partners are added by owners** on the Partners screen, after checking their ID. The account must be in their own name.
- **The app must call `checkAsk` before signing, then `Arrived`**, so one "it arrived" releases one order. It rebuilds the signature's contents from the words on screen, so a hijacked server can't show one thing and have another signed. The app must have the contract's address built in, never take it from us.
- **One checkout, one way to pay.** While an order is open the engine refuses a crypto quote and the checkout can't run out, even through a long dispute. The business's address is fixed when the order starts.
- **A checkout completes only on the contract's own event**, seen by the payment watcher. Our record of the order is never enough.
- **The buyer's name comes from the identity check**, never from what they type.
- If a crypto address was shown before the customer chose local money and is paid too, the checkout is flagged for a person. It isn't refunded automatically.

## Settling a dispute

In the owner dashboard, under Disputes. Each case shows what was agreed beside what arrived. Every choice takes a passkey and a written reason.

| Choice | When | What happens |
| --- | --- | --- |
| Ask the partner to confirm | The full amount was seen arriving and the name isn't clearly someone else's | The partner gets a fresh 30 minutes to sign. The shop is paid, no penalty |
| Pay the shop | The partner kept the customer's money | The partner also loses the 5% penalty and is paused |
| Return the dollars | Nothing arrived, or it was sent back | The shop isn't paid |

The last two only record a decision and show the exact call for the resolver's group wallet. **The dashboard can't move the dollars.** Money reported after a dispute opened still counts as evidence.

## Known limits

- **A customer who pays but never presses "I've sent it"** isn't protected if the partner also stays silent: the dollars go back 11 minutes after the time to pay. The page must make that button impossible to miss and offer help afterwards.
- **A partner typing in arrivals by hand** can lie, but only into a dispute, where the dollars stay held. Prefer automatic bank messages.
- **The resolver is trusted** to choose fairly between the two ways out. Keep it a group approval, with someone outside the company on it.
- **Reversible payment methods** must never be added. The contract can't take back dollars after a chargeback.
- A partner confirming from their own wallet during a dispute is counted as a loss and paused until someone looks.

## Before it can be used

1. **Law:** a written answer for each country. Large markets generally want this kind of platform licensed (see the plan). `Country.open` stays false until then.
2. **Audit** of `RecievrLocal.sol` by an outside firm.
3. **The signer** (Senfive repository) must offer the calls below. Recievr has no keys of its own.
4. The checkout screens, partner app, identity check, independent market rates and bank-message connections.
5. In `main.ts`: build the `LocalService`, watch the contract's `Paid` events with a `RouterWatcher`, and call `tick` in the loop.

### What the signer must do

`POST /v1/local/send`: `{ "idempotencyKey", "chain", "contract", "data" }`. Same transport checks as today. Send with no value, and only when:

- `contract` is the address in the signer's own settings;
- `data` is one of `reserve`, `confirm`, `release` (from a gas-only key) or `mark` (from the desk key), exactly encoded;
- the same key was never sent with different data. The same key again returns the same transaction.

Never `resolve` or `setDesk`: those belong to the Safe.
