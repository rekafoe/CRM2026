import {
  attachAmountsToOrder,
  computeItemLineTotal,
  computeOrderAmounts,
  discountedItemAmounts,
  issueCashRemainder,
  parseMoneyInput,
  shouldSkipOfflineIssueSeal,
} from '../utils/orderAmounts';

describe('orderAmounts', () => {
  it('computeItemLineTotal prefers storedTotalCost', () => {
    expect(
      computeItemLineTotal({
        price: 86,
        quantity: 10,
        params: { storedTotalCost: 328 },
      })
    ).toBe(328);
  });

  it('computeItemLineTotal falls back to price × quantity', () => {
    expect(
      computeItemLineTotal({ price: 32.8, quantity: 10, params: {} })
    ).toBe(328);
  });

  it('parseMoneyInput accepts strings with comma', () => {
    expect(parseMoneyInput('92,95')).toBe(92.95);
    expect(parseMoneyInput(110.5)).toBe(110.5);
  });

  it('computeItemLineTotal accepts storedTotalCost as numeric string', () => {
    expect(
      computeItemLineTotal({
        price: 1.7,
        quantity: 65,
        params: { storedTotalCost: '92.95' as unknown as number },
      })
    ).toBe(92.95);
  });

  it('computeItemLineTotal adds serviceCost', () => {
    expect(
      computeItemLineTotal({
        price: 100,
        quantity: 1,
        serviceCost: 15,
        params: { storedTotalCost: 100 },
      })
    ).toBe(115);
  });

  it('discountedItemAmounts keeps the order discount on the stored line total', () => {
    expect(
      discountedItemAmounts(
        [{ price: 2, quantity: 100, params: { storedTotalCost: 200 } }],
        10,
      ),
    ).toEqual([180]);
    expect(
      discountedItemAmounts(
        [{ price: 250, quantity: 1, params: { storedTotalCost: 200 } }],
        10,
      ),
    ).toEqual([180]);
  });

  it('computeOrderAmounts applies discount and debt', () => {
    const amounts = computeOrderAmounts({
      items: [{ price: 100, quantity: 2, params: { storedTotalCost: 200 } }],
      discount_percent: 10,
      prepaymentAmount: 50,
    });
    expect(amounts.subtotal).toBe(200);
    expect(amounts.discountAmount).toBe(20);
    expect(amounts.totalAmount).toBe(180);
    expect(amounts.debt).toBe(130);
  });

  it('computeOrderAmounts applies markup as a negative discount percent', () => {
    const amounts = computeOrderAmounts({
      items: [{ price: 100, quantity: 2, params: { storedTotalCost: 200 } }],
      discount_percent: -10,
      prepaymentAmount: 50,
    });
    expect(amounts.subtotal).toBe(200);
    expect(amounts.discountAmount).toBe(-20);
    expect(amounts.totalAmount).toBe(220);
    expect(amounts.debt).toBe(170);
    expect(
      discountedItemAmounts(
        [{ price: 100, quantity: 2, params: { storedTotalCost: 200 } }],
        -10,
      ),
    ).toEqual([220]);
  });

  it('attachAmountsToOrder sets lineTotal on items', () => {
    const order = attachAmountsToOrder({
      id: 1,
      items: [{ price: 10, quantity: 3, params: { storedTotalCost: 30 } }],
      discount_percent: 0,
      prepaymentAmount: 0,
    } as any);
    expect(order.items[0].lineTotal).toBe(30);
    expect(order.subtotal).toBe(30);
    expect(order.bonusSpent).toBe(0);
    expect(order.totalAmount).toBe(30);
  });

  it('computeOrderAmounts subtracts bonus_spent from totalAmount and debt without going negative', () => {
    const amounts = computeOrderAmounts({
      items: [{ price: 50, quantity: 2, params: { storedTotalCost: 100 } }],
      discount_percent: 0,
      bonus_spent: 25,
      prepaymentAmount: 30,
    });
    expect(amounts.subtotal).toBe(100);
    expect(amounts.bonusSpent).toBe(25);
    expect(amounts.totalAmount).toBe(75);
    expect(amounts.debt).toBe(45);

    const capped = computeOrderAmounts({
      items: [{ price: 20, quantity: 1, params: { storedTotalCost: 20 } }],
      bonus_spent: 50,
      prepaymentAmount: 0,
    });
    expect(capped.bonusSpent).toBe(20);
    expect(capped.totalAmount).toBe(0);
    expect(capped.debt).toBe(0);
  });

  it('issue remainder ignores unpaid BePaid and keeps paid prepayment', () => {
    expect(
      issueCashRemainder(100, { prepaymentAmount: 40, prepaymentStatus: 'paid', paymentMethod: 'offline' }),
    ).toBe(60);
    expect(
      issueCashRemainder(100, { prepaymentAmount: 40, prepaymentStatus: 'pending', paymentMethod: 'online' }),
    ).toBe(100);
    expect(
      issueCashRemainder(180, { prepaymentAmount: 0, prepaymentStatus: null, paymentMethod: null }),
    ).toBe(180);
    expect(
      issueCashRemainder(100, { prepaymentAmount: 100, prepaymentStatus: 'paid', paymentMethod: 'offline' }),
    ).toBe(0);
  });

  it('issue remainder treats invoice bank transfer as already collected', () => {
    // prepay по счёту: status=bank, method=online — в кассу дня не идёт, но при выдаче остаток 0
    expect(
      issueCashRemainder(250, {
        prepaymentAmount: 250,
        prepaymentStatus: 'bank',
        paymentMethod: 'online',
      }),
    ).toBe(0);
    expect(
      issueCashRemainder(250, {
        prepaymentAmount: 100,
        prepaymentStatus: 'bank',
        paymentMethod: 'online',
      }),
    ).toBe(150);
  });

  it('skips offline issue seal for unpaid invoice (legal_payments / bank live off order prepaid)', () => {
    expect(
      shouldSkipOfflineIssueSeal({
        payment_channel: 'invoice',
        prepaymentAmount: null,
        prepaymentStatus: null,
        paymentMethod: null,
      }),
    ).toBe(true)
    expect(
      shouldSkipOfflineIssueSeal({
        payment_channel: 'invoice',
        prepaymentAmount: 0,
        prepaymentStatus: null,
      }),
    ).toBe(true)
    expect(
      shouldSkipOfflineIssueSeal({
        payment_channel: 'invoice',
        prepaymentAmount: 100,
        prepaymentStatus: 'pending',
        paymentMethod: 'online',
      }),
    ).toBe(true)
    expect(
      shouldSkipOfflineIssueSeal({
        payment_channel: 'invoice',
        prepaymentAmount: 100,
        prepaymentStatus: 'bank',
        paymentMethod: 'online',
      }),
    ).toBe(false)
    expect(
      shouldSkipOfflineIssueSeal({
        payment_channel: 'cash',
        prepaymentAmount: null,
        prepaymentStatus: null,
      }),
    ).toBe(false)
  })
});
