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
4. The API, checkout, partner app, identity check, bank-message connections and dispute screen.

### What the signer must do

`POST /v1/local/send`: `{ "idempotencyKey", "chain", "contract", "data" }`. Same transport checks as today. Send with no value, and only when:

- `contract` is the address in the signer's own settings;
- `data` is one of `reserve`, `confirm`, `release` (from a gas-only key) or `mark` (from the desk key), exactly encoded;
- the same key was never sent with different data. The same key again returns the same transaction.

Never `resolve` or `setDesk`: those belong to the Safe.
