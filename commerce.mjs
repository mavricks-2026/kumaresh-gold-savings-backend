import { assert, choice, grams, id, minute, money, text } from './store.mjs';

const orderQuery = 'SELECT o.*, q.user_id, q.total_paise, q.weight, q.scheme_id, ' +
  'r.paise_per_gram, r.purity_id, p.metal, s.cadence FROM orders o ' +
  'JOIN quotes q ON q.id = o.quote_id JOIN rates r ON r.id = q.rate_id ' +
  'JOIN purities p ON p.id = r.purity_id LEFT JOIN schemes s ON s.id = q.scheme_id';

export function commerceRoutes(route, { get, all, run, atomic }) {
  const metal = (value) => choice(value, 'metal', ['gold', 'silver']);
  const gramsByPurity = (user, purity) => get(
    'SELECT COALESCE(SUM(weight), 0) AS weight FROM wallet_entries WHERE user_id = ? AND purity_id = ?', user, purity).weight;
  const reservedGrams = (user, purity) => get(
    'SELECT COALESCE(SUM(q.reserved), 0) AS weight FROM pickup_requests r JOIN pickup_quotes q ON q.id = r.quote_id ' +
    "JOIN inventory i ON i.id = q.item_id WHERE q.user_id = ? AND i.purity_id = ? AND r.status = 'ready'", user, purity).weight;

  function orderFor(orderId, value, userId) {
    const order = get(orderQuery + ' WHERE o.id = ? AND p.metal = ? AND q.user_id = ?', orderId, metal(value), userId);
    assert(order, 404, 'Order not found');
    return order;
  }

  function orderSummary(order) {
    return {
      id: order.id, quoteId: order.quote_id, metal: order.metal, purity: order.purity_id,
      totalPaise: order.total_paise, ratePaisePerGram: order.paise_per_gram,
      estimatedGrams: grams(order.weight), schemeId: order.scheme_id,
      planId: order.plan_id, cadence: order.cadence, status: order.status,
    };
  }

  function postActivity(user, purity, type, source, amount, weight) {
    const reference = id();
    run('INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      reference, user, purity, type, source, amount, weight, Date.now());
    return reference;
  }

  function settle(order, attemptId, status) {
    run('UPDATE payment_attempts SET status = ? WHERE id = ?', status, attemptId);
    let planId = order.plan_id;
    if (status === 'succeeded') {
      assert(order.status !== 'succeeded', 409, 'Order is already paid');
      if (order.scheme_id && !planId) {
        planId = id();
        run("INSERT INTO plans VALUES (?, ?, ?, ?, 'awaiting_authorization', ?)",
          planId, order.user_id, order.scheme_id, order.total_paise, Date.now());
      }
      run('INSERT INTO wallet_entries VALUES (?, ?, ?, ?, ?)',
        id(), order.user_id, order.purity_id, order.id, order.weight);
      postActivity(order.user_id, order.purity_id, order.scheme_id ? 'savings_contribution' : 'purchase',
        order.id, order.total_paise, order.weight);
    }
    run('UPDATE orders SET status = ?, plan_id = ? WHERE id = ?', status, planId, order.id);
  }

  route('GET', '/metals/:metal/rates', ({ params }) => ({
    rates: all('SELECT r.id, p.id AS purity, p.label, r.paise_per_gram AS ratePaisePerGram, r.effective_at AS effectiveAt ' +
      'FROM rates r JOIN purities p ON p.id = r.purity_id WHERE p.metal = ? AND r.id = ' +
      '(SELECT id FROM rates WHERE purity_id = p.id AND effective_at <= ? ORDER BY effective_at DESC, id LIMIT 1)',
      metal(params.metal), Date.now()),
  }), { public: true });

  const schemeQuery = 'SELECT s.id, s.name, s.cadence, s.purity_id AS purity, ' +
    's.minimum_paise AS minimumPaise, s.duration FROM schemes s JOIN purities p ON p.id = s.purity_id WHERE p.metal = ?';
  route('GET', '/metals/:metal/savings/schemes', ({ params, url }) => {
    const cadence = url.searchParams.get('cadence');
    const value = metal(params.metal);
    return { schemes: cadence ? all(schemeQuery + ' AND s.cadence = ?', value, cadence) : all(schemeQuery, value) };
  }, { public: true });
  route('GET', '/metals/:metal/savings/schemes/:id', ({ params }) => {
    const scheme = get(schemeQuery + ' AND s.id = ?', metal(params.metal), params.id);
    assert(scheme, 404, 'Scheme not found');
    return scheme;
  }, { public: true });

  const planQuery = 'SELECT pl.id, pl.scheme_id AS schemeId, s.name, s.purity_id AS purity, s.cadence, ' +
    'pl.contribution_paise AS contributionPaise, pl.status, pl.created_at AS createdAt FROM plans pl ' +
    'JOIN schemes s ON s.id = pl.scheme_id JOIN purities p ON p.id = s.purity_id WHERE pl.user_id = ? AND p.metal = ?';
  route('GET', '/me/metals/:metal/savings/plans', ({ user, params }) =>
    ({ plans: all(planQuery + ' ORDER BY pl.created_at DESC', user.id, metal(params.metal)) }));
  route('GET', '/me/metals/:metal/savings/plans/:id', ({ user, params }) => {
    const plan = get(planQuery + ' AND pl.id = ?', user.id, metal(params.metal), params.id);
    assert(plan, 404, 'Plan not found');
    return plan;
  });

  route('POST', '/metals/:metal/quotes', ({ user, params, body }) => {
    const value = metal(params.metal);
    const amount = money(body.amountPaise);
    const purpose = choice(body.purpose, 'purpose', ['purchase', 'contribution']);
    const planId = body.planId === undefined ? null : text(body.planId, 'planId');
    assert(purpose === 'contribution' || (!planId && body.schemeId === undefined), 400, 'Purchase quotes cannot use a savings plan');
    let schemeId = null;
    let purity = body.purity;
    if (purpose === 'contribution') {
      const plan = planId ? get(planQuery + ' AND pl.id = ?', user.id, value, planId) : null;
      assert(!planId || plan, 404, 'Plan not found');
      schemeId = plan?.schemeId ?? text(body.schemeId, 'schemeId');
      assert(body.schemeId === undefined || body.schemeId === schemeId, 400, 'Scheme does not match plan');
      const scheme = get(schemeQuery + ' AND s.id = ?', value, schemeId);
      assert(scheme, 404, 'Scheme not found');
      assert(purity === undefined || purity === scheme.purity, 400, 'Purity does not match scheme');
      assert(amount >= scheme.minimumPaise, 400, 'Amount is below the scheme minimum');
      purity = scheme.purity;
    }
    const rate = get('SELECT r.* FROM rates r JOIN purities p ON p.id = r.purity_id ' +
      'WHERE p.metal = ? AND p.id = ? AND r.effective_at <= ? ORDER BY r.effective_at DESC, r.id LIMIT 1',
      value, text(purity, 'purity'), Date.now());
    assert(rate, 404, 'Rate not available for this metal and purity');
    const quoteWeight = BigInt(amount) * 1_000_000n / BigInt(rate.paise_per_gram);
    assert(quoteWeight > 0n && quoteWeight <= BigInt(Number.MAX_SAFE_INTEGER), 400, 'Amount exceeds supported quote precision');
    const weight = Number(quoteWeight);
    const quoteId = id();
    const expiresAt = Date.now() + 5 * minute;
    run('INSERT INTO quotes VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      quoteId, user.id, rate.id, schemeId, planId, amount, weight, expiresAt);
    return { id: quoteId, metal: value, purity, schemeId, planId, ratePaisePerGram: rate.paise_per_gram,
      totalPaise: amount, estimatedGrams: grams(weight), expiresAt };
  });

  route('POST', '/metals/:metal/orders', ({ user, params, body }) => atomic(() => {
    const value = metal(params.metal);
    const quote = get('SELECT q.* FROM quotes q JOIN rates r ON r.id = q.rate_id JOIN purities p ON p.id = r.purity_id ' +
      'WHERE q.id = ? AND q.user_id = ? AND p.metal = ?', text(body.quoteId, 'quoteId'), user.id, value);
    assert(quote, 404, 'Quote not found');
    const order = get('SELECT id FROM orders WHERE quote_id = ?', quote.id);
    if (order) return orderSummary(orderFor(order.id, value, user.id));
    assert(quote.expires_at > Date.now(), 409, 'Quote expired');
    const orderId = id();
    run("INSERT INTO orders VALUES (?, ?, ?, 'unpaid')", orderId, quote.id, quote.plan_id);
    return orderSummary(orderFor(orderId, value, user.id));
  }));
  route('GET', '/metals/:metal/orders/:id', ({ user, params }) =>
    orderSummary(orderFor(params.id, params.metal, user.id)));

  route('POST', '/metals/:metal/orders/:id/payment-attempts', ({ user, params, body, req }) => atomic(() => {
    const order = orderFor(params.id, params.metal, user.id);
    const key = text(req.headers['idempotency-key'], 'Idempotency-Key');
    const scenario = choice(body.scenario, 'scenario', ['succeeded', 'failed', 'pending']);
    const previous = get('SELECT * FROM payment_attempts WHERE order_id = ? AND request_key = ?', order.id, key);
    if (previous) {
      assert(previous.scenario === scenario, 409, 'Idempotency key was used with a different scenario');
      return { id: previous.id, status: previous.status };
    }
    assert(order.status !== 'succeeded' && order.status !== 'pending', 409, 'This order already has a paid or pending attempt');
    const attemptId = id();
    run('INSERT INTO payment_attempts VALUES (?, ?, ?, ?, ?)', attemptId, order.id, key, scenario, scenario);
    settle(order, attemptId, scenario);
    return { id: attemptId, status: scenario };
  }));
  route('GET', '/metals/:metal/orders/:id/payment-attempts/:attempt', ({ user, params }) => {
    const order = orderFor(params.id, params.metal, user.id);
    const attempt = get('SELECT id, status FROM payment_attempts WHERE id = ? AND order_id = ?', params.attempt, order.id);
    assert(attempt, 404, 'Payment attempt not found');
    return attempt;
  });
  route('POST', '/demo/metals/:metal/orders/:id/payment-attempts/:attempt/resolve', ({ user, params, body }) => atomic(() => {
    const order = orderFor(params.id, params.metal, user.id);
    const attempt = get('SELECT id, status FROM payment_attempts WHERE id = ? AND order_id = ?', params.attempt, order.id);
    assert(attempt, 404, 'Payment attempt not found');
    const status = choice(body.status, 'status', ['succeeded', 'failed']);
    if (attempt.status === status) return attempt;
    assert(attempt.status === 'pending', 409, 'Payment attempt is already resolved');
    settle(order, attempt.id, status);
    return { id: attempt.id, status };
  }));
  route('GET', '/metals/:metal/orders/:id/confirmation', ({ user, params }) => {
    const order = orderFor(params.id, params.metal, user.id);
    const entry = get('SELECT w.weight, a.id AS reference FROM wallet_entries w JOIN activity a ON a.source_id = w.order_id ' +
      'WHERE w.order_id = ?', order.id);
    return { ...orderSummary(order), reference: entry?.reference ?? null, creditedGrams: entry ? grams(entry.weight) : null };
  });

  route('GET', '/me/metals/:metal/wallet', ({ user, params }) => {
    const value = metal(params.metal);
    const balances = all('SELECT id, label FROM purities WHERE metal = ?', value).map((purity) => {
      const total = gramsByPurity(user.id, purity.id);
      return { purity: purity.id, label: purity.label, totalGrams: grams(total),
        availableGrams: grams(total - reservedGrams(user.id, purity.id)) };
    });
    return { metal: value, balances };
  });

  const activityQuery = 'SELECT a.id, a.kind, a.source_id AS sourceId, a.amount_paise AS amountPaise, a.weight, ' +
    'a.created_at AS createdAt, p.metal, p.id AS purity, i.name AS itemName FROM activity a ' +
    'JOIN purities p ON p.id = a.purity_id LEFT JOIN pickup_requests pr ON pr.id = a.source_id ' +
    'LEFT JOIN pickup_quotes pq ON pq.id = pr.quote_id LEFT JOIN inventory i ON i.id = pq.item_id WHERE a.user_id = ?';
  function historyRow(row) {
    const { weight, ...entry } = row;
    return { ...entry, grams: grams(weight) };
  }
  function history(query, url, ...bindings) {
    const limit = Number(url.searchParams.get('limit') ?? 25);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 && Number.isSafeInteger(offset) && offset >= 0,
      400, 'Invalid pagination');
    const entries = all(query + ' ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?', ...bindings, limit + 1, offset);
    return { entries: entries.slice(0, limit).map(historyRow), nextOffset: entries.length > limit ? offset + limit : null };
  }
  route('GET', '/me/activity', ({ user, url }) => history(activityQuery, url, user.id));
  route('GET', '/me/metals/:metal/transactions', ({ user, params, url }) =>
    history(activityQuery + ' AND p.metal = ?', url, user.id, metal(params.metal)));
  route('GET', '/me/metals/:metal/transactions/:id', ({ user, params }) => {
    const row = get(activityQuery + ' AND p.metal = ? AND a.id = ?', user.id, metal(params.metal), params.id);
    assert(row, 404, 'Transaction not found');
    return historyRow(row);
  });

  const stockQuery = "SELECT i.*, s.name AS shop_name FROM inventory i JOIN shops s ON s.id = i.shop_id " +
    "JOIN purities p ON p.id = i.purity_id WHERE p.metal = 'gold' AND NOT EXISTS (" +
    "SELECT 1 FROM pickup_requests r JOIN pickup_quotes q ON q.id = r.quote_id WHERE q.item_id = i.id AND r.status = 'ready')";
  route('GET', '/shops/:id/gold/pickup-items', ({ params }) => {
    const shop = get('SELECT * FROM shops WHERE id = ?', params.id);
    assert(shop, 404, 'Shop not found');
    return { shop, items: all(stockQuery + ' AND i.shop_id = ?', shop.id).map((item) =>
      ({ id: item.id, name: item.name, purity: item.purity_id, itemGrams: grams(item.weight) })) };
  });

  function allocation(userId, item) {
    const available = gramsByPurity(userId, item.purity_id) - reservedGrams(userId, item.purity_id);
    return Math.min(available, item.weight);
  }

  route('POST', '/gold/pickup-quotes', ({ user, body }) => atomic(() => {
    const item = get(stockQuery + ' AND i.id = ? AND i.shop_id = ?', text(body.itemId, 'itemId'), text(body.shopId, 'shopId'));
    assert(item, 404, 'Pickup item not available');
    const reserved = allocation(user.id, item);
    assert(reserved > 0, 409, 'Matching Gold balance is required in the demo');
    const quoteId = id();
    const due = item.weight - reserved;
    const expiresAt = Date.now() + 5 * minute;
    run('INSERT INTO pickup_quotes VALUES (?, ?, ?, ?, ?, ?, ?)', quoteId, user.id, item.id, item.weight, reserved, due, expiresAt);
    return { id: quoteId, itemId: item.id, itemName: item.name, shopId: item.shop_id, purity: item.purity_id,
      itemGrams: grams(item.weight), reservedGrams: grams(reserved), dueGrams: grams(due), expiresAt };
  }));
  function pickup(user, requestId) {
    const record = get('SELECT r.*, q.reserved, q.due, q.item_weight, i.name, i.purity_id, i.shop_id ' +
      'FROM pickup_requests r JOIN pickup_quotes q ON q.id = r.quote_id JOIN inventory i ON i.id = q.item_id ' +
      'WHERE r.id = ? AND q.user_id = ?', requestId, user.id);
    assert(record, 404, 'Pickup request not found');
    return { id: record.id, status: record.status, itemName: record.name, shopId: record.shop_id, purity: record.purity_id,
      itemGrams: grams(record.item_weight), reservedGrams: grams(record.reserved), dueGrams: grams(record.due) };
  }
  route('POST', '/gold/pickup-requests', ({ user, body }) => atomic(() => {
    const quote = get('SELECT * FROM pickup_quotes WHERE id = ? AND user_id = ?', text(body.quoteId, 'quoteId'), user.id);
    assert(quote, 404, 'Pickup quote not found');
    const existing = get('SELECT id FROM pickup_requests WHERE quote_id = ?', quote.id);
    if (existing) return pickup(user, existing.id);
    const item = get(stockQuery + ' AND i.id = ?', quote.item_id);
    assert(item && quote.expires_at > Date.now() && item.weight === quote.item_weight &&
      allocation(user.id, item) === quote.reserved, 409, 'Pickup quote changed or expired. Request a new quote.');
    const requestId = id();
    run("INSERT INTO pickup_requests VALUES (?, ?, 'ready')", requestId, quote.id);
    postActivity(user.id, item.purity_id, 'pickup_reserved', requestId, null, quote.reserved);
    return pickup(user, requestId);
  }));
  route('GET', '/gold/pickup-requests/:id', ({ user, params }) => pickup(user, params.id));
}
