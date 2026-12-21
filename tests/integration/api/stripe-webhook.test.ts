import { POST } from '@/app/api/webhooks/stripe/route'

// Mock Stripe library
jest.mock('@/lib/stripe', () => ({
  constructWebhookEvent: jest.fn(),
  retrieveSubscription: jest.fn(),
  PLATFORM_METADATA: { platform: 'InsegnaMi' },
  stripe: { charges: { retrieve: jest.fn() } },
}))

// Mock Redis
jest.mock('@/lib/redis', () => ({
  redis: {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn().mockResolvedValue(true),
    getJSON: jest.fn().mockResolvedValue(null),
    setJSON: jest.fn().mockResolvedValue(true),
  },
}))

// Mock Prisma
jest.mock('@/lib/db', () => ({
  prisma: {
    plan: { findFirst: jest.fn() },
    subscription: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    tenant: { update: jest.fn(), findUnique: jest.fn() },
    payment: { update: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    platformSettings: { findUnique: jest.fn() },
    $transaction: jest.fn((fn: any) => fn({
      subscription: {
        upsert: jest.fn(),
        update: jest.fn(),
      },
      tenant: { update: jest.fn() },
      tenantAddon: { updateMany: jest.fn() },
    })),
  },
}))

// Mock movimenti contabili (esercitati dai test dedicati in accounting)
jest.mock('@/lib/accounting/movements', () => ({
  syncPaymentMovement: jest.fn(),
  reversePaymentMovement: jest.fn(),
}))

// Mock ricevuta C6 (esercitata dai test dedicati in payment-receipt)
jest.mock('@/lib/payments/receipts', () => ({
  sendPaymentReceipt: jest.fn(),
}))

// Mock add-on reconciliation (esercitata dai test dedicati in stripe-addons)
jest.mock('@/lib/billing/stripe-addons', () => ({
  reconcileAddonItems: jest.fn().mockResolvedValue(undefined),
}))

// Mock notifiche commerciali (esercitate dai test dedicati in billing-notifications)
jest.mock('@/lib/notifications/billing-notifications', () => ({
  notifyTenantAdmins: jest.fn(),
}))

// Mock sanitizeError
jest.mock('@/lib/api-middleware', () => ({
  sanitizeError: (err: any) => err?.message || 'Unknown error',
}))

const { constructWebhookEvent, retrieveSubscription, stripe } = require('@/lib/stripe')
const { redis } = require('@/lib/redis')
const { prisma } = require('@/lib/db')
const { notifyTenantAdmins } = require('@/lib/notifications/billing-notifications')
const { syncPaymentMovement, reversePaymentMovement } = require('@/lib/accounting/movements')
const { sendPaymentReceipt } = require('@/lib/payments/receipts')

function createRequest(body: string, signature: string | null = 'valid-sig') {
  const headers = new Map<string, string>()
  if (signature) headers.set('stripe-signature', signature)

  return {
    text: () => Promise.resolve(body),
    headers: {
      get: (key: string) => headers.get(key) || null,
    },
  } as any
}

describe('/api/webhooks/stripe', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    redis.get.mockResolvedValue(null) // Not processed by default
    redis.set.mockResolvedValue('OK')
    // Default: nessun riscontro in DB (i singoli test sovrascrivono)
    prisma.tenant.findUnique.mockResolvedValue(null)
    prisma.subscription.findUnique.mockResolvedValue(null)
    prisma.payment.findUnique.mockResolvedValue(null)
    // mockResolvedValue (non solo clear) per annullare eventuali mockRejectedValue dei test precedenti
    notifyTenantAdmins.mockResolvedValue(1)
    prisma.payment.updateMany.mockResolvedValue({ count: 1 })
    prisma.payment.update.mockResolvedValue({})
    prisma.subscription.update.mockResolvedValue({})
    prisma.subscription.updateMany.mockResolvedValue({ count: 1 })
    prisma.tenant.update.mockResolvedValue({})
    // Nessun singleton PlatformSettings di default → fallback graceDays 7
    prisma.platformSettings.findUnique.mockResolvedValue(null)
    syncPaymentMovement.mockResolvedValue({ movementId: 'mov-1', reason: 'created' })
    reversePaymentMovement.mockResolvedValue({ deleted: true })
    sendPaymentReceipt.mockResolvedValue(undefined)
  })

  it('returns 400 when Stripe signature is missing', async () => {
    const req = createRequest('{}', null)
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toBe('Missing Stripe signature')
  })

  it('returns 400 when signature verification fails', async () => {
    constructWebhookEvent.mockImplementation(() => {
      throw new Error('Invalid signature')
    })

    const req = createRequest('{}', 'bad-sig')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toBe('Webhook signature verification failed')
  })

  it('returns 200 with deduplicated flag for already-processed events', async () => {
    redis.get.mockResolvedValue('processed')
    constructWebhookEvent.mockReturnValue({
      id: 'evt_duplicate',
      type: 'checkout.session.completed',
      data: { object: {} },
    })

    const req = createRequest('{}')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.deduplicated).toBe(true)
    // Should NOT call prisma at all
    expect(prisma.subscription.upsert).not.toHaveBeenCalled()
  })

  it('handles checkout.session.completed with subscription mode', async () => {
    const mockEvent = {
      id: 'evt_sub_checkout',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          metadata: { platform: 'InsegnaMi', tenantId: 'tenant-1' },
          subscription: 'sub_123',
          customer: 'cus_123',
        },
      },
    }
    constructWebhookEvent.mockReturnValue(mockEvent)
    retrieveSubscription.mockResolvedValue({
      status: 'active',
      items: { data: [{ price: { id: 'price_abc' } }] },
      current_period_start: 1700000000,
      current_period_end: 1702592000,
      trial_start: null,
      trial_end: null,
    })
    prisma.plan.findFirst.mockResolvedValue({
      id: 'plan-1',
      slug: 'professional',
      name: 'Professional',
    })

    const req = createRequest('{}')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
    expect(prisma.$transaction).toHaveBeenCalled()
    expect(redis.set).toHaveBeenCalledWith('stripe:event:evt_sub_checkout', 'processed', 86400)
  })

  it('handles customer.subscription.updated — updates status', async () => {
    const mockEvent = {
      id: 'evt_sub_updated',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_123',
          status: 'past_due',
          items: { data: [{ price: { id: 'price_abc' } }] },
          current_period_start: 1700000000,
          current_period_end: 1702592000,
          cancel_at_period_end: false,
          canceled_at: null,
          trial_end: null,
        },
      },
    }
    constructWebhookEvent.mockReturnValue(mockEvent)
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-db-1',
      tenantId: 'tenant-1',
      planId: 'plan-1',
    })
    prisma.plan.findFirst.mockResolvedValue({
      id: 'plan-1',
      slug: 'professional',
    })

    const req = createRequest('{}')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
    expect(prisma.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { stripeSubscriptionId: 'sub_123' },
        data: expect.objectContaining({
          status: 'PAST_DUE',
        }),
      })
    )
  })

  it('handles customer.subscription.deleted — sets CANCELLED', async () => {
    const mockEvent = {
      id: 'evt_sub_deleted',
      type: 'customer.subscription.deleted',
      data: {
        object: { id: 'sub_123' },
      },
    }
    constructWebhookEvent.mockReturnValue(mockEvent)
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-db-1',
      tenantId: 'tenant-1',
    })

    const req = createRequest('{}')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
    expect(prisma.$transaction).toHaveBeenCalled()
  })

  it('acknowledges unknown event types with 200', async () => {
    constructWebhookEvent.mockReturnValue({
      id: 'evt_unknown',
      type: 'some.unknown.event',
      data: { object: {} },
    })

    const req = createRequest('{}')
    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
    expect(redis.set).toHaveBeenCalledWith('stripe:event:evt_unknown', 'processed', 86400)
  })

  // ========================================
  // Platform filter (account Stripe condiviso tra più applicativi)
  // ========================================
  describe('platform filter', () => {
    it('ignores checkout events from another platform without touching the DB', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_foreign_checkout',
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            metadata: { platform: 'RisparmiAmi', tenantId: 'tenant-other-app' },
            subscription: 'sub_foreign',
            customer: 'cus_foreign',
          },
        },
      })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.ignored).toBe('foreign-platform')
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(prisma.subscription.upsert).not.toHaveBeenCalled()
      expect(prisma.payment.update).not.toHaveBeenCalled()
      // L'evento estraneo viene marcato processed per non riesaminarlo
      expect(redis.set).toHaveBeenCalledWith('stripe:event:evt_foreign_checkout', 'processed', 86400)
    })

    it('ignores subscription events with no metadata and no DB match', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_foreign_sub',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_unknown',
            customer: 'cus_unknown',
            status: 'active',
            metadata: {},
            items: { data: [{ price: { id: 'price_foreign' } }] },
          },
        },
      })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.ignored).toBe('foreign-platform')
      expect(prisma.subscription.update).not.toHaveBeenCalled()
      expect(prisma.subscription.upsert).not.toHaveBeenCalled()
    })

    it('still processes subscription events without metadata when the customer is ours (backfill)', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_backfill_sub',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_new_unknown',
            customer: 'cus_ours',
            status: 'active',
            metadata: {},
            items: { data: [{ price: { id: 'price_abc' } }] },
            current_period_start: 1700000000,
            current_period_end: 1702592000,
            cancel_at_period_end: false,
            canceled_at: null,
            trial_start: null,
            trial_end: null,
          },
        },
      })
      // Subscription non in DB, ma il customer appartiene a un nostro tenant
      prisma.subscription.findUnique.mockResolvedValue(null)
      prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1' })
      prisma.plan.findFirst.mockResolvedValue({ id: 'plan-1', slug: 'professional' })
      prisma.subscription.upsert.mockResolvedValue({
        id: 'sub-db-new',
        tenantId: 'tenant-1',
        planId: 'plan-1',
      })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.received).toBe(true)
      expect(data.ignored).toBeUndefined()
      expect(prisma.subscription.upsert).toHaveBeenCalled()
    })

    it('ignores invoice events whose subscription/customer is not ours', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_foreign_invoice',
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_foreign',
            subscription: 'sub_foreign',
            customer: 'cus_foreign',
          },
        },
      })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.ignored).toBe('foreign-platform')
      expect(prisma.subscription.updateMany).not.toHaveBeenCalled()
    })

    it('ignores payment_intent events without a known paymentId', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_foreign_pi',
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_foreign',
            metadata: { paymentId: 'payment-other-app' },
          },
        },
      })
      prisma.payment.findUnique.mockResolvedValue(null)

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.ignored).toBe('foreign-platform')
      expect(prisma.payment.update).not.toHaveBeenCalled()
    })
  })

  // ========================================
  // Semantica errori: 500 su errori genuini (Stripe ritenta)
  // ========================================
  describe('error semantics', () => {
    it('returns 500 and does NOT mark the event processed when handling fails', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_ours_failing',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_123',
            customer: 'cus_123',
            status: 'active',
            metadata: { platform: 'InsegnaMi', tenantId: 'tenant-1' },
            items: { data: [{ price: { id: 'price_abc' } }] },
            current_period_start: 1700000000,
            current_period_end: 1702592000,
            cancel_at_period_end: false,
            canceled_at: null,
            trial_end: null,
          },
        },
      })
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
      })
      prisma.plan.findFirst.mockResolvedValue({ id: 'plan-1', slug: 'professional' })
      prisma.subscription.update.mockRejectedValue(new Error('DB down'))

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(500)
      expect(redis.set).not.toHaveBeenCalledWith(
        'stripe:event:evt_ours_failing',
        'processed',
        86400
      )
    })

    it('still returns 400 for invalid signatures (no retry storm)', async () => {
      constructWebhookEvent.mockImplementation(() => {
        throw new Error('Invalid signature')
      })

      const req = createRequest('{}', 'bad-sig')
      const response = await POST(req)

      expect(response.status).toBe(400)
    })
  })

  // ========================================
  // trial_will_end → promemoria fine prova agli admin
  // ========================================
  describe('customer.subscription.trial_will_end', () => {
    function trialWillEndEvent(overrides: Record<string, any> = {}) {
      return {
        id: 'evt_trial_will_end',
        type: 'customer.subscription.trial_will_end',
        data: {
          object: {
            id: 'sub_123',
            customer: 'cus_123',
            metadata: {},
            trial_end: 1702592000,
            ...overrides,
          },
        },
      }
    }

    it('notifica gli admin del tenant quando la subscription è nostra', async () => {
      constructWebhookEvent.mockReturnValue(trialWillEndEvent())
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
      })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.received).toBe(true)
      expect(notifyTenantAdmins).toHaveBeenCalledTimes(1)
      expect(notifyTenantAdmins).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({
          title: expect.stringContaining('prova'),
          actionUrl: '/dashboard/billing',
        })
      )
    })

    it('ignora subscription sconosciute (foreign) senza notificare', async () => {
      constructWebhookEvent.mockReturnValue(trialWillEndEvent({ id: 'sub_unknown', customer: 'cus_unknown' }))
      prisma.subscription.findUnique.mockResolvedValue(null)
      prisma.tenant.findUnique.mockResolvedValue(null)

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.ignored).toBe('foreign-platform')
      expect(notifyTenantAdmins).not.toHaveBeenCalled()
    })
  })

  // ========================================
  // Email transazionali commerciali (fire-and-forget)
  // ========================================
  describe('commercial notifications', () => {
    it('checkout.session.completed (subscription) → notifica attivazione una sola volta', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_sub_checkout_notify',
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            metadata: { platform: 'InsegnaMi', tenantId: 'tenant-1' },
            subscription: 'sub_123',
            customer: 'cus_123',
          },
        },
      })
      retrieveSubscription.mockResolvedValue({
        status: 'active',
        items: { data: [{ price: { id: 'price_abc' } }] },
        current_period_start: 1700000000,
        current_period_end: 1702592000,
        trial_start: null,
        trial_end: null,
      })
      prisma.plan.findFirst.mockResolvedValue({
        id: 'plan-1',
        slug: 'professional',
        name: 'Professional',
      })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(notifyTenantAdmins).toHaveBeenCalledTimes(1)
      expect(notifyTenantAdmins).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({
          title: expect.stringContaining('Professional'),
        })
      )
    })

    function subscriptionUpdatedEvent() {
      return {
        id: 'evt_sub_updated_notify',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_123',
            customer: 'cus_123',
            status: 'active',
            metadata: { platform: 'InsegnaMi', tenantId: 'tenant-1' },
            items: { data: [{ price: { id: 'price_abc' } }] },
            current_period_start: 1700000000,
            current_period_end: 1702592000,
            cancel_at_period_end: false,
            canceled_at: null,
            trial_end: null,
          },
        },
      }
    }

    it('subscription.updated con lo stesso piano → NESSUNA notifica', async () => {
      constructWebhookEvent.mockReturnValue(subscriptionUpdatedEvent())
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
      })
      prisma.plan.findFirst.mockResolvedValue({
        id: 'plan-1',
        slug: 'professional',
        name: 'Professional',
      })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(notifyTenantAdmins).not.toHaveBeenCalled()
    })

    it('subscription.updated con piano diverso → notifica "Piano aggiornato"', async () => {
      constructWebhookEvent.mockReturnValue(subscriptionUpdatedEvent())
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-1', // piano attuale in DB...
      })
      prisma.plan.findFirst.mockResolvedValue({
        id: 'plan-2', // ...diverso da quello risolto dal price Stripe
        slug: 'enterprise',
        name: 'Enterprise',
      })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(notifyTenantAdmins).toHaveBeenCalledTimes(1)
      expect(notifyTenantAdmins).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({
          title: expect.stringContaining('Enterprise'),
        })
      )
    })

    function invoiceFailedEvent() {
      return {
        id: 'evt_invoice_failed_notify',
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_123',
            subscription: 'sub_123',
            customer: 'cus_123',
          },
        },
      }
    }

    it('invoice.payment_failed → notifica gli admin con actionUrl billing', async () => {
      constructWebhookEvent.mockReturnValue(invoiceFailedEvent())
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
      })
      prisma.subscription.updateMany.mockResolvedValue({ count: 1 })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(notifyTenantAdmins).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({
          title: expect.stringContaining('Pagamento non riuscito'),
          actionUrl: '/dashboard/billing',
        })
      )
    })

    it('il fallimento della notifica NON trasforma la risposta in 500 (fire-and-forget)', async () => {
      constructWebhookEvent.mockReturnValue(invoiceFailedEvent())
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
      })
      prisma.subscription.updateMany.mockResolvedValue({ count: 1 })
      notifyTenantAdmins.mockRejectedValue(new Error('SMTP down'))

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.received).toBe(true)
      // L'evento viene comunque marcato processed: niente retry storm
      expect(redis.set).toHaveBeenCalledWith(
        'stripe:event:evt_invoice_failed_notify',
        'processed',
        86400
      )
    })
  })

  // ========================================
  // One-time payment: update scoped per tenant
  // ========================================
  describe('one-time payment scoping', () => {
    function oneTimeCheckoutEvent(metadata: Record<string, string>) {
      return {
        id: 'evt_onetime_checkout',
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'payment',
            metadata: { platform: 'InsegnaMi', ...metadata },
            payment_intent: 'pi_123',
          },
        },
      }
    }

    it('con tenantId nei metadata → updateMany scoped su id E tenantId', async () => {
      constructWebhookEvent.mockReturnValue(
        oneTimeCheckoutEvent({ paymentId: 'payment-1', tenantId: 'tenant-1' })
      )
      prisma.payment.updateMany.mockResolvedValue({ count: 1 })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(prisma.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'payment-1', tenantId: 'tenant-1' },
          data: expect.objectContaining({ status: 'PAID' }),
        })
      )
      // Niente update non-scoped: il vecchio prisma.payment.update va in pensione
      expect(prisma.payment.update).not.toHaveBeenCalled()
    })

    it('senza tenantId nei metadata → updateMany solo per id', async () => {
      constructWebhookEvent.mockReturnValue(oneTimeCheckoutEvent({ paymentId: 'payment-1' }))
      prisma.payment.updateMany.mockResolvedValue({ count: 1 })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(prisma.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'payment-1' },
        })
      )
    })

    it('updateMany count 0 (payment inesistente o tenant mismatch) → 200 senza throw', async () => {
      constructWebhookEvent.mockReturnValue(
        oneTimeCheckoutEvent({ paymentId: 'payment-ghost', tenantId: 'tenant-other' })
      )
      prisma.payment.updateMany.mockResolvedValue({ count: 0 })

      const req = createRequest('{}')
      const response = await POST(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.received).toBe(true)
      // Ack: l'evento viene marcato processed, Stripe non deve ritentare
      expect(redis.set).toHaveBeenCalledWith(
        'stripe:event:evt_onetime_checkout',
        'processed',
        86400
      )

      // Nessun payment marcato PAID → niente movimento né ricevuta
      expect(syncPaymentMovement).not.toHaveBeenCalled()
      expect(sendPaymentReceipt).not.toHaveBeenCalled()
    })

    it('payment marcato PAID → movimento REVENUE + ricevuta C6', async () => {
      constructWebhookEvent.mockReturnValue(
        oneTimeCheckoutEvent({ paymentId: 'payment-1', tenantId: 'tenant-1' })
      )
      prisma.payment.updateMany.mockResolvedValue({ count: 1 })
      // Payment riletto per la ricevuta (post updateMany)
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment-1',
        tenantId: 'tenant-1',
        studentId: 'student-1',
        amount: 100,
        description: 'Retta ottobre',
        paidDate: new Date(),
      })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(syncPaymentMovement).toHaveBeenCalledWith(prisma, 'payment-1')
      expect(sendPaymentReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'payment-1', tenantId: 'tenant-1', studentId: 'student-1' })
      )
    })
  })

  // ========================================
  // Subscription.interval (mensile/annuale) scritto dal webhook
  // ========================================
  describe('subscription interval', () => {
    function updatedEventWithInterval(interval: 'month' | 'year') {
      return {
        id: `evt_interval_${interval}`,
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_123',
            customer: 'cus_123',
            status: 'active',
            metadata: { platform: 'InsegnaMi', tenantId: 'tenant-1' },
            items: { data: [{ price: { id: 'price_abc', recurring: { interval } } }] },
            current_period_start: 1700000000,
            current_period_end: 1702592000,
            cancel_at_period_end: false,
            canceled_at: null,
            trial_end: null,
          },
        },
      }
    }

    it.each([
      ['year', 'YEARLY'],
      ['month', 'MONTHLY'],
    ] as const)('price recurring %s → interval %s scritto sulla subscription', async (stripeInterval, expected) => {
      constructWebhookEvent.mockReturnValue(updatedEventWithInterval(stripeInterval))
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
      })
      prisma.plan.findFirst.mockResolvedValue({ id: 'plan-1', slug: 'professional' })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { stripeSubscriptionId: 'sub_123' },
          data: expect.objectContaining({ interval: expected }),
        })
      )
    })

    it("l'item add-on non pilota l'intervallo: conta l'item del piano", async () => {
      const event = updatedEventWithInterval('year')
      // primo item = add-on mensile, secondo = piano annuale
      event.data.object.items.data = [
        {
          price: {
            id: 'price_addon',
            recurring: { interval: 'month' },
            metadata: { addonType: 'EXTRA_STUDENTS' },
          },
        },
        { price: { id: 'price_abc', recurring: { interval: 'year' } } },
      ] as any
      constructWebhookEvent.mockReturnValue(event)
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
      })
      prisma.plan.findFirst.mockResolvedValue({ id: 'plan-1', slug: 'professional' })

      const req = createRequest('{}')
      const response = await POST(req)

      expect(response.status).toBe(200)
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ interval: 'YEARLY' }),
        })
      )
    })

    it('tenant.plan viene scritto lowercase al cambio piano', async () => {
      constructWebhookEvent.mockReturnValue(updatedEventWithInterval('month'))
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-db-1',
        tenantId: 'tenant-1',
        planId: 'plan-old',
      })
      prisma.plan.findFirst.mockResolvedValue({ id: 'plan-1', slug: 'Professional', name: 'Professional' })

      const req = createRequest('{}')
      await POST(req)

      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tenant-1' },
          data: { plan: 'professional' },
        })
      )
    })
  })

  // ========================================
  // Grace period (dunning) su invoice.payment_failed / payment_succeeded
  // ========================================
  describe('grace period', () => {
    function invoiceEvent(type: string) {
      return {
        id: `evt_${type.replace(/\./g, '_')}`,
        type,
        data: {
          object: {
            id: 'in_123',
            subscription: 'sub_123',
            customer: 'cus_123',
          },
        },
      }
    }

    it('invoice.payment_failed → PAST_DUE con gracePeriodEnd = now + graceDays (PlatformSettings)', async () => {
      constructWebhookEvent.mockReturnValue(invoiceEvent('invoice.payment_failed'))
      prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-db-1', tenantId: 'tenant-1' })
      prisma.platformSettings.findUnique.mockResolvedValue({ graceDays: 10 })

      const before = Date.now()
      const req = createRequest('{}')
      const response = await POST(req)
      const after = Date.now()

      expect(response.status).toBe(200)
      const call = prisma.subscription.updateMany.mock.calls.find(
        (c: any[]) => c[0]?.data?.status === 'PAST_DUE'
      )
      expect(call).toBeDefined()
      const grace: Date = call![0].data.gracePeriodEnd
      expect(grace).toBeInstanceOf(Date)
      const TEN_DAYS = 10 * 24 * 60 * 60 * 1000
      expect(grace.getTime()).toBeGreaterThanOrEqual(before + TEN_DAYS)
      expect(grace.getTime()).toBeLessThanOrEqual(after + TEN_DAYS)
      // La cache di accesso viene invalidata (il redis mock espone del)
      expect(redis.del).toHaveBeenCalled()
    })

    it('invoice.payment_failed senza PlatformSettings → fallback 7 giorni', async () => {
      constructWebhookEvent.mockReturnValue(invoiceEvent('invoice.payment_failed'))
      prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-db-1', tenantId: 'tenant-1' })
      prisma.platformSettings.findUnique.mockResolvedValue(null)

      const before = Date.now()
      await POST(createRequest('{}'))
      const after = Date.now()

      const call = prisma.subscription.updateMany.mock.calls.find(
        (c: any[]) => c[0]?.data?.status === 'PAST_DUE'
      )
      const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000
      const grace: Date = call![0].data.gracePeriodEnd
      expect(grace.getTime()).toBeGreaterThanOrEqual(before + SEVEN_DAYS)
      expect(grace.getTime()).toBeLessThanOrEqual(after + SEVEN_DAYS)
    })

    it.each([['invoice.payment_succeeded'], ['invoice.paid']])(
      '%s → azzera gracePeriodEnd',
      async (type) => {
        constructWebhookEvent.mockReturnValue(invoiceEvent(type))
        prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-db-1', tenantId: 'tenant-1' })

        const response = await POST(createRequest('{}'))

        expect(response.status).toBe(200)
        expect(prisma.subscription.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { stripeSubscriptionId: 'sub_123' },
            data: { gracePeriodEnd: null },
          })
        )
      }
    )
  })

  // ========================================
  // charge.refunded → payment CANCELLED + storno movimento
  // ========================================
  describe('charge.refunded', () => {
    it('marca il payment CANCELLED e chiama reversePaymentMovement', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_refund',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_123',
            metadata: { platform: 'InsegnaMi', paymentId: 'payment-1' },
          },
        },
      })

      const response = await POST(createRequest('{}'))

      expect(response.status).toBe(200)
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'payment-1' },
          data: expect.objectContaining({ status: 'CANCELLED' }),
        })
      )
      expect(reversePaymentMovement).toHaveBeenCalledWith(prisma, 'payment-1')
    })

    it('senza paymentId nei metadata non tocca nulla', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_refund_nopay',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_456',
            metadata: { platform: 'InsegnaMi' },
          },
        },
      })

      const response = await POST(createRequest('{}'))

      expect(response.status).toBe(200)
      expect(prisma.payment.update).not.toHaveBeenCalled()
      expect(reversePaymentMovement).not.toHaveBeenCalled()
    })
  })

  // ========================================
  // charge.dispute.created → nota sul payment + notifica admin (nessuna
  // modifica a stato/contabilità: l'esito del chargeback non è noto qui)
  // ========================================
  describe('charge.dispute.created', () => {
    it('nota il payment collegato e notifica gli admin del tenant', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_dispute',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_123',
            charge: 'ch_789',
            amount: 2900,
            currency: 'eur',
            reason: 'fraudulent',
            metadata: {},
          },
        },
      })
      stripe.charges.retrieve.mockResolvedValue({
        metadata: { paymentId: 'payment-1' },
      })
      // classifyEvent deve risolvere 'ours' prima che il case scatti:
      // verifica che il paymentId risultante dalla charge esista a DB.
      prisma.payment.findUnique.mockResolvedValue({ id: 'payment-1' })
      prisma.payment.update.mockResolvedValue({ tenantId: 'tenant-1' })

      const response = await POST(createRequest('{}'))

      expect(response.status).toBe(200)
      expect(stripe.charges.retrieve).toHaveBeenCalledWith('ch_789')
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'payment-1' },
          data: expect.objectContaining({ notes: expect.stringContaining('chargeback') }),
        })
      )
      expect(notifyTenantAdmins).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({ title: expect.stringContaining('Contestazione'), priority: 'URGENT' })
      )
    })

    it('charge non nostra (nessun paymentId risolvibile) → ack 200 senza mutazioni', async () => {
      constructWebhookEvent.mockReturnValue({
        id: 'evt_dispute_foreign',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_456',
            charge: 'ch_999',
            amount: 500,
            currency: 'eur',
            reason: 'duplicate',
            metadata: {},
          },
        },
      })
      stripe.charges.retrieve.mockResolvedValue({ metadata: {} })

      const response = await POST(createRequest('{}'))

      expect(response.status).toBe(200)
      expect(prisma.payment.update).not.toHaveBeenCalled()
      expect(notifyTenantAdmins).not.toHaveBeenCalled()
    })
  })
})
