// Creates the StackMinder products and prices in your Stripe account (run once
// in test mode, once in live mode). Safe to run again: it reuses prices with
// the same lookup key. Prints the six STRIPE_PRICE_* values to put in
// Replit Secrets.
//
// Usage (Replit Shell): npm run stripe:setup
import Stripe from 'stripe';
import { PRICE_CATALOG, PRICE_KEYS } from '../src/billing/stripe.js';

const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error('Add STRIPE_SECRET_KEY to Replit Secrets first.');
  process.exit(1);
}
const stripe = new Stripe(key);
const products = new Map<string, string>();

for (const k of PRICE_KEYS) {
  const c = PRICE_CATALOG[k];
  const lookup = `stackminder_${k}`;
  const found = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
  if (found.data[0]) {
    console.log(`STRIPE_PRICE_${k.toUpperCase()}=${found.data[0].id}`);
    continue;
  }
  let productId = products.get(c.product);
  if (!productId) {
    const existing = await stripe.products.search({ query: `name:'${c.product}' AND active:'true'` }).catch(() => ({ data: [] as Stripe.Product[] }));
    productId = existing.data[0]?.id ?? (await stripe.products.create({ name: c.product })).id;
    products.set(c.product, productId);
  }
  const price = await stripe.prices.create({
    product: productId,
    currency: 'usd',
    unit_amount: c.amount,
    recurring: { interval: c.interval },
    nickname: c.nickname,
    lookup_key: lookup,
  });
  console.log(`STRIPE_PRICE_${k.toUpperCase()}=${price.id}`);
}
console.log('\nCopy the lines above into Replit Secrets.');
