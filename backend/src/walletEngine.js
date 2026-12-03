const db = require('./db');
const { D, round2, round4 } = require('./decimalMath');

/**
 * Per-user in-process FIFO mutex to guarantee strict serialization of concurrent
 * balance-changing operations even when running against in-memory SQLite or single-node Express.
 */
const userLocks = new Map();

async function withUserLock(userId, fn) {
  const uk = String(db.userKeyOf(userId));
  const prev = userLocks.get(uk) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => next, () => next);
  userLocks.set(uk, tail);

  try {
    await prev;
    return await db.pgDb.withPgWalletLock(userId, async () => {
      return await fn();
    });
  } finally {
    release();
    if (userLocks.get(uk) === tail) {
      userLocks.delete(uk);
    }
  }
}

/**
 * Wallet Accounting Policy:
 *  - cash_balance: Settled cash in wallet (deposits - withdrawals + realized cash flows - charges).
 *  - blocked_margin: Cash earmarked as collateral for open futures / short options / delivery obligations.
 *    MARGIN_BLOCK and MARGIN_RELEASE never alter cash_balance and are NEVER expenses.
 *  - unreleased_premium_credit: Premium credited to cash_balance upon SELL TO OPEN options; held non-spendable
 *    against new risk until the short option leg closes or settles at expiry.
 *  - available_funds = cash_balance - blocked_margin - unreleased_premium_credit.
 */
function ensureWallet(userId = null) {
  const uk = db.userKeyOf(userId);
  let wallet = db.getWallet(userId);
  if (wallet) return wallet;

  // Backfill from existing user balance / legacy settings without losing prior funds or positions
  let initialDeposit = 0;
  if (userId) {
    const u = db.getUserById(userId);
    initialDeposit = u ? round2(u.deposited_balance || u.balance || 0) : 0;
  } else {
    initialDeposit = round2(db.getSetting('paper_balance', '0'));
  }

  // Account for any pre-existing positions if hydrating legacy state without wallet row
  const existingPos = db.getPositions({ userId });
  let legacyRealised = D(0);
  let legacyCharges = D(0);
  let legacyMargin = D(0);
  for (const p of existingPos) {
    if (db.userKeyOf(p.user_id) !== uk && uk !== 0) continue;
    legacyRealised = legacyRealised.plus(D(p.realised_pnl || 0));
    legacyCharges = legacyCharges.plus(D(p.total_charges ?? p.total_brokerage ?? 0));
    if (p.net_qty > 0) {
      legacyMargin = legacyMargin.plus(D(p.buy_avg_price || 0).mul(p.net_qty));
    } else if (p.net_qty < 0) {
      legacyMargin = legacyMargin.plus(D(p.used_margin || D(p.sell_avg_price || 0).mul(Math.abs(p.net_qty))));
    }
  }

  const now = new Date().toISOString();
  const cashInit = round2(D(initialDeposit).plus(legacyRealised).minus(legacyCharges));
  wallet = db.saveWallet({
    user_id: userId || null,
    user_key: uk,
    currency: 'INR',
    cash_balance: cashInit,
    blocked_margin: round2(legacyMargin),
    unreleased_premium_credit: 0,
    realized_gross_pnl: round2(legacyRealised),
    total_charges: round2(legacyCharges),
    deposited_total: initialDeposit,
    withdrawn_total: 0,
    created_at: now,
    updated_at: now,
  });

  if (initialDeposit > 0) {
    db.insertWalletLedger({
      user_id: userId || null,
      user_key: uk,
      wallet_id: wallet.id,
      entry_type: 'DEPOSIT',
      amount: initialDeposit,
      cash_delta: initialDeposit,
      blocked_margin_delta: 0,
      unreleased_premium_delta: 0,
      balance_after: initialDeposit,
      blocked_margin_after: 0,
      reference_type: 'FUNDING',
      reference_id: 'OPENING_MIGRATION',
      idempotency_key: `OPENING_MIGRATION:${uk}`,
      metadata: { note: 'Opening wallet backfill from existing account balance' },
      created_at: now,
    });
  }

  if (!legacyRealised.isZero()) {
    const rVal = round2(legacyRealised);
    db.insertWalletLedger({
      user_id: userId || null,
      user_key: uk,
      wallet_id: wallet.id,
      entry_type: rVal >= 0 ? 'REALIZED_PNL_CREDIT' : 'REALIZED_PNL_DEBIT',
      amount: Math.abs(rVal),
      cash_delta: rVal,
      blocked_margin_delta: 0,
      unreleased_premium_delta: 0,
      balance_after: round2(D(initialDeposit).plus(legacyRealised)),
      blocked_margin_after: 0,
      reference_type: 'SYSTEM',
      reference_id: 'LEGACY_PNL_SYNC',
      idempotency_key: `LEGACY_PNL_SYNC:${uk}`,
      created_at: now,
    });
  }

  if (legacyCharges.gt(0)) {
    const cVal = round2(legacyCharges);
    db.insertWalletLedger({
      user_id: userId || null,
      user_key: uk,
      wallet_id: wallet.id,
      entry_type: 'BROKERAGE',
      amount: cVal,
      cash_delta: -cVal,
      blocked_margin_delta: 0,
      unreleased_premium_delta: 0,
      balance_after: cashInit,
      blocked_margin_after: 0,
      reference_type: 'SYSTEM',
      reference_id: 'LEGACY_CHARGES_SYNC',
      idempotency_key: `LEGACY_CHARGES_SYNC:${uk}`,
      created_at: now,
    });
  }

  if (legacyMargin.gt(0)) {
    const mVal = round2(legacyMargin);
    db.insertWalletLedger({
      user_id: userId || null,
      user_key: uk,
      wallet_id: wallet.id,
      entry_type: 'MARGIN_BLOCK',
      amount: mVal,
      cash_delta: 0,
      blocked_margin_delta: mVal,
      unreleased_premium_delta: 0,
      balance_after: cashInit,
      blocked_margin_after: mVal,
      reference_type: 'SYSTEM',
      reference_id: 'LEGACY_MARGIN_SYNC',
      idempotency_key: `LEGACY_MARGIN_SYNC:${uk}`,
      created_at: now,
    });
  }

  return wallet;
}

/**
 * Posts one or more immutable ledger entries and atomically updates the wallet balance.
 */
function postLedgerEntries({
  userId = null,
  entries = [],
  realizedGrossPnlDelta = 0,
  chargesDelta = 0,
  depositDelta = 0,
  withdrawDelta = 0,
}) {
  return db.transaction(() => {
    const wallet = ensureWallet(userId);
    let cash = D(wallet.cash_balance);
    let blocked = D(wallet.blocked_margin);
    let unreleased = D(wallet.unreleased_premium_credit);
    let realizedGross = D(wallet.realized_gross_pnl);
    let totalCharges = D(wallet.total_charges);
    let depositedTotal = D(wallet.deposited_total);
    let withdrawnTotal = D(wallet.withdrawn_total);

    const posted = [];
    const now = new Date().toISOString();

    for (const e of entries) {
      if (e.idempotency_key) {
        const dup = db.db.prepare('SELECT * FROM wallet_ledger WHERE idempotency_key = ?').get(e.idempotency_key);
        if (dup) {
          posted.push(dup);
          continue;
        }
      }

      const cashDelta = D(e.cash_delta || 0);
      const marginDelta = D(e.blocked_margin_delta || 0);
      const premDelta = D(e.unreleased_premium_delta || 0);

      // Zero-delta noise guard (still allow explicit 0-cash margin events only if margin changes)
      if (cashDelta.isZero() && marginDelta.isZero() && premDelta.isZero()) {
        continue;
      }

      cash = cash.plus(cashDelta);
      blocked = DecimalMaxZero(blocked.plus(marginDelta));
      unreleased = DecimalMaxZero(unreleased.plus(premDelta));

      const rec = db.insertWalletLedger({
        user_id: userId || null,
        user_key: wallet.user_key,
        wallet_id: wallet.id,
        entry_type: e.entry_type,
        amount: round4(e.amount != null ? D(e.amount) : (cashDelta.isZero() ? marginDelta.abs() : cashDelta.abs())),
        cash_delta: round4(cashDelta),
        blocked_margin_delta: round4(marginDelta),
        unreleased_premium_delta: round4(premDelta),
        balance_after: round4(cash),
        blocked_margin_after: round4(blocked),
        reference_type: e.reference_type || 'ORDER',
        reference_id: e.reference_id || null,
        symbol: e.symbol || null,
        idempotency_key: e.idempotency_key || null,
        metadata: e.metadata || null,
        created_at: e.created_at || now,
      });
      posted.push(rec);
    }

    realizedGross = realizedGross.plus(D(realizedGrossPnlDelta || 0));
    totalCharges = totalCharges.plus(D(chargesDelta || 0));
    depositedTotal = depositedTotal.plus(D(depositDelta || 0));
    withdrawnTotal = withdrawnTotal.plus(D(withdrawDelta || 0));

    const updatedWallet = db.saveWallet({
      ...wallet,
      cash_balance: round4(cash),
      blocked_margin: round4(blocked),
      unreleased_premium_credit: round4(unreleased),
      realized_gross_pnl: round4(realizedGross),
      total_charges: round4(totalCharges),
      deposited_total: round4(depositedTotal),
      withdrawn_total: round4(withdrawnTotal),
      updated_at: now,
    });

    // Keep legacy user/setting fields synced without overwriting with wrong numbers
    if (depositDelta > 0 || withdrawDelta > 0) {
      const netDeposited = round2(depositedTotal.minus(withdrawnTotal));
      if (userId) {
        db.setUserDepositedBalance(userId, netDeposited);
      } else {
        db.setSetting('paper_balance', String(netDeposited));
      }
    }

    return {
      wallet: formatWalletSummary(updatedWallet),
      entries: posted,
    };
  });
}

function DecimalMaxZero(d) {
  return d.lt(0) ? D(0) : d;
}

function depositFunds(amount, { userId = null, idempotencyKey = null, note = 'Paper funds deposit' } = {}) {
  const amt = D(amount);
  if (amt.lte(0)) throw new Error('Deposit amount must be positive');
  const amtRounded = round2(amt);

  return postLedgerEntries({
    userId,
    depositDelta: amtRounded,
    entries: [{
      entry_type: 'DEPOSIT',
      amount: amtRounded,
      cash_delta: amtRounded,
      reference_type: 'FUNDING',
      reference_id: idempotencyKey || ('DEP-' + Date.now()),
      idempotency_key: idempotencyKey || null,
      metadata: { note },
    }],
  });
}

function withdrawFunds(amount, { userId = null, idempotencyKey = null, note = 'Paper funds withdrawal' } = {}) {
  const amt = D(amount);
  if (amt.lte(0)) throw new Error('Withdrawal amount must be positive');
  const amtRounded = round2(amt);

  const summary = getWalletSummary({ userId });
  if (D(amtRounded).gt(D(summary.availableFunds))) {
    const err = new Error(`Insufficient available funds for withdrawal: Requested ₹${amtRounded.toFixed(2)}, Available ₹${summary.availableFunds.toFixed(2)}`);
    err.code = 'INSUFFICIENT_FUNDS';
    throw err;
  }

  return postLedgerEntries({
    userId,
    withdrawDelta: amtRounded,
    entries: [{
      entry_type: 'WITHDRAWAL',
      amount: amtRounded,
      cash_delta: -amtRounded,
      reference_type: 'FUNDING',
      reference_id: idempotencyKey || ('WDR-' + Date.now()),
      idempotency_key: idempotencyKey || null,
      metadata: { note },
    }],
  });
}

function resetWallet(startingBalance = 0, { userId = null } = {}) {
  const amt = round2(Math.max(0, Number(startingBalance) || 0));
  db.clearPortfolioData(userId);
  if (userId) {
    db.setUserDepositedBalance(userId, 0);
  } else {
    db.setSetting('paper_balance', '0');
  }
  const now = new Date().toISOString();
  const uk = db.userKeyOf(userId);
  db.saveWallet({
    user_id: userId || null,
    user_key: uk,
    currency: 'INR',
    cash_balance: 0,
    blocked_margin: 0,
    unreleased_premium_credit: 0,
    realized_gross_pnl: 0,
    total_charges: 0,
    deposited_total: 0,
    withdrawn_total: 0,
    created_at: now,
    updated_at: now,
  });

  if (amt > 0) {
    return depositFunds(amt, { userId, note: 'Portfolio reset initial capital' }).wallet;
  }
  return getWalletSummary({ userId });
}

function formatWalletSummary(w) {
  const cash = D(w.cash_balance || 0);
  const blocked = D(w.blocked_margin || 0);
  const unreleased = D(w.unreleased_premium_credit || 0);
  const available = cash.minus(blocked).minus(unreleased);
  const deposited = D(w.deposited_total || 0).minus(D(w.withdrawn_total || 0));
  const realizedGross = D(w.realized_gross_pnl || 0);
  const charges = D(w.total_charges || 0);
  const realizedNet = realizedGross.minus(charges);

  return {
    walletId: w.id || null,
    userId: w.user_id || null,
    currency: w.currency || 'INR',
    cashBalance: round2(cash),
    blockedMargin: round2(blocked),
    unreleasedPremiumCredit: round2(unreleased),
    availableFunds: round2(available.lt(0) ? D(0) : available),
    rawAvailableFunds: round2(available),
    depositedBalance: round2(deposited),
    realizedGrossPnl: round2(realizedGross),
    realizedNetPnl: round2(realizedNet),
    totalCharges: round2(charges),
    // Frontend legacy compatibility aliases:
    availableBalance: round2(available.lt(0) ? D(0) : available),
    usedMargin: round2(blocked),
    realisedPnl: round2(realizedGross),
    totalBrokerage: round2(charges),
  };
}

function getWalletSummary({ userId = null } = {}) {
  const wallet = ensureWallet(userId);
  return formatWalletSummary(wallet);
}

/**
 * Reconciles the wallet snapshot directly against the immutable ledger entries.
 * Verifies:
 *   wallet.cash_balance === SUM(ledger.cash_delta)
 *   wallet.blocked_margin === SUM(ledger.blocked_margin_delta) (clamped >= 0)
 *   wallet.unreleased_premium_credit === SUM(ledger.unreleased_premium_delta) (clamped >= 0)
 */
function reconcileWallet({ userId = null } = {}) {
  const wallet = ensureWallet(userId);
  const rows = db.db.prepare('SELECT * FROM wallet_ledger WHERE user_key = ? ORDER BY id ASC').all(wallet.user_key);

  let sumCash = D(0);
  let sumMargin = D(0);
  let sumUnreleased = D(0);
  let sumExpenses = D(0);

  const expenseTypes = new Set(['BROKERAGE', 'STT', 'GST', 'EXCHANGE_CHARGES', 'SEBI_CHARGES', 'STAMP_DUTY']);

  for (const r of rows) {
    sumCash = sumCash.plus(D(r.cash_delta || 0));
    sumMargin = sumMargin.plus(D(r.blocked_margin_delta || 0));
    sumUnreleased = sumUnreleased.plus(D(r.unreleased_premium_delta || 0));
    if (expenseTypes.has(r.entry_type)) {
      sumExpenses = sumExpenses.plus(D(r.cash_delta || 0).abs());
    }
  }

  const cashDiff = D(wallet.cash_balance).minus(sumCash).abs();
  const marginDiff = D(wallet.blocked_margin).minus(DecimalMaxZero(sumMargin)).abs();
  const unreleasedDiff = D(wallet.unreleased_premium_credit).minus(DecimalMaxZero(sumUnreleased)).abs();

  const isReconciled = cashDiff.lte(D('0.01')) && marginDiff.lte(D('0.01')) && unreleasedDiff.lte(D('0.01'));

  return {
    isReconciled,
    entriesCount: rows.length,
    walletCashBalance: round2(wallet.cash_balance),
    ledgerCashSum: round2(sumCash),
    cashDiscrepancy: round2(cashDiff),
    walletBlockedMargin: round2(wallet.blocked_margin),
    ledgerBlockedMarginSum: round2(DecimalMaxZero(sumMargin)),
    marginDiscrepancy: round2(marginDiff),
    walletUnreleasedPremium: round2(wallet.unreleased_premium_credit),
    ledgerUnreleasedPremiumSum: round2(DecimalMaxZero(sumUnreleased)),
    totalExpensesInLedger: round2(sumExpenses),
  };
}

module.exports = {
  withUserLock,
  ensureWallet,
  postLedgerEntries,
  depositFunds,
  withdrawFunds,
  resetWallet,
  getWalletSummary,
  formatWalletSummary,
  reconcileWallet,
};

