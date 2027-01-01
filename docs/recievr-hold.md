# Protected payments

The buyer's money waits in a contract, `RecievrHold.sol`, until they say the order arrived or their time to object runs
out. It makes a first purchase from a stranger safe without showing anyone the seller's record.

**Off.** Written and attacked on a local chain, not deployed, not audited, and not connected to the checkout. Nothing in
the servers mentions it, so no setting turns it on.

## What happens to the money

| Situation | Where it goes |
| --- | --- |
| Buyer says it arrived | Seller, less 1%, at once |
| Seller gives it back | Buyer, all of it |
| Seller doesn't send in time | Buyer, all of it |
| Sent, no objection in time | Seller, less 1% |
| Buyer objects | Waits. They settle it, or the group approval splits it after a day |
| Nobody ever decides | Buyer, 60 days after objecting |

There is no other way out: no owner, upgrade, pause, or function that takes an address to send to.

## Who can do what

| Key | Worst it can do if stolen |
| --- | --- |
| Desk (our server) | Start buyers' clocks early. They still have their full time to object. Takes nothing |
| Resolver (a Safe) | Decide open disputes wrongly, between that buyer and that seller. Can't touch undisputed money |
| Buyer's wallet | Pay the seller early on that buyer's own orders |
| Seller's wallet | Give that seller's buyers their money back |

## Known limits

- A buyer can object to an order that did arrive. That costs them nothing and the seller waits for a decision, so it needs
  proof of delivery and a cap per buyer before it opens.
- If the coin's issuer blocks the seller's or buyer's wallet, money for that wallet waits until it's unblocked or the
  other side settles.
- The buyer needs their own wallet. Money sent from an exchange can't be protected, because there's no one to give it
  back to or ask.

## Before it opens

1. An outside audit, and a legal view on holding customers' money this way in each country.
2. Connect it: the checkout's choice (waiting for the payment screens' design), watching `Protected`, `Sent`, `Disputed`
   and `Settled` from two providers, and a seller's order that says "paid, protected" and never "yours" until `Settled`.
3. The decisions screen for disputes, the same way local payments have one.
4. A deployment plan that refuses a resolver that isn't a contract.
