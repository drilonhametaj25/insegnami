import { POST } from '@/app/api/auth/reset-password/route'

// BUGFIX: questa route impostava emailVerified ma non status='ACTIVE'. Chi
// non aveva ancora mai cliccato il link di conferma (status INACTIVE)
// restava quindi bloccato per sempre fuori dal login ("credenziali non
// valide") anche con la password nuova corretta.

jest.mock('@/lib/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    userTenant: {
      findFirst: jest.fn(),
    },
    tenant: {
      update: jest.fn(),
    },
  },
}))

jest.mock('@/lib/auth-utils', () => ({
  hashPassword: jest.fn(() => Promise.resolve('hashed-new-password')),
}))

jest.mock('@/lib/rate-limit', () => ({
  rateLimiters: {
    passwordReset: jest.fn(() => Promise.resolve({ success: true })),
  },
}))

const { prisma } = require('@/lib/db')

function createRequest(body: any) {
  return { json: () => Promise.resolve(body) } as any
}

const VALID_PASSWORD = 'NuovaPassword1'

describe('/api/auth/reset-password', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prisma.user.update.mockResolvedValue({})
    prisma.userTenant.findFirst.mockResolvedValue(null)
    prisma.tenant.update.mockResolvedValue({})
  })

  it('attiva un account INACTIVE (mai verificato) al reset riuscito', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'mario@scuola.it',
      status: 'INACTIVE',
    })

    // POST ritorna NextResponse | undefined solo per il ramo rate-limit
    // (mockato qui a success:true, quindi sempre definito in questo test).
    const response = (await POST(
      createRequest({ token: 'valid-token', email: 'mario@scuola.it', password: VALID_PASSWORD })
    ))!

    expect(response.status).toBe(200)
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({ status: 'ACTIVE' }),
      })
    )
  })

  it('NON riattiva un account SUSPENDED da un admin', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-2',
      email: 'sospeso@scuola.it',
      status: 'SUSPENDED',
    })

    await POST(createRequest({ token: 'valid-token', email: 'sospeso@scuola.it', password: VALID_PASSWORD }))

    const call = prisma.user.update.mock.calls[0][0]
    expect(call.data.status).toBeUndefined()
  })

  it('non tocca lo status di un account già ACTIVE', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-3',
      email: 'attivo@scuola.it',
      status: 'ACTIVE',
    })

    await POST(createRequest({ token: 'valid-token', email: 'attivo@scuola.it', password: VALID_PASSWORD }))

    const call = prisma.user.update.mock.calls[0][0]
    expect(call.data.status).toBeUndefined()
  })

  it('attiva anche il tenant collegato quando l\'utente era INACTIVE', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-4',
      email: 'direttore@scuola.it',
      status: 'INACTIVE',
    })
    prisma.userTenant.findFirst.mockResolvedValue({ tenantId: 'tenant-1', role: 'DIRECTOR' })

    await POST(createRequest({ token: 'valid-token', email: 'direttore@scuola.it', password: VALID_PASSWORD }))

    expect(prisma.tenant.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'tenant-1' }, data: { isActive: true } })
    )
  })

  // BUGFIX gemello: l'email va normalizzata come al login (lib/auth.ts),
  // altrimenti chi digita un case diverso da come fu salvata non trova mai
  // l'utente.
  it('normalizza l\'email in minuscolo prima della ricerca', async () => {
    prisma.user.findUnique.mockResolvedValue(null)

    await POST(createRequest({ token: 'valid-token', email: 'Mario.Rossi@Scuola.IT', password: VALID_PASSWORD }))

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ email: 'mario.rossi@scuola.it' }),
      })
    )
  })
})
