import { POST } from '@/app/api/auth/register/route'

// Mock dependencies
jest.mock('@/lib/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
    tenant: {
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findUnique: jest.fn(),
    },
    userTenant: {
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    verificationToken: {
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}))

jest.mock('@/lib/email', () => ({
  sendEmail: jest.fn(),
}))

jest.mock('@/lib/config', () => ({
  isSaaSMode: true,
}))

// requireActual: slugifyUnique reale (la logica slug è sotto test), solo il
// token di verifica è mockato per determinismo
jest.mock('@/lib/auth-utils', () => ({
  ...jest.requireActual('@/lib/auth-utils'),
  generateVerificationToken: jest.fn(() => 'mock-verification-token'),
}))

jest.mock('@/lib/api-middleware', () => ({
  escapeHtml: (str: string) => str.replace(/[&<>"']/g, ''),
}))

jest.mock('@/lib/stripe', () => ({
  getOrCreateCustomer: jest.fn(() => Promise.resolve({ id: 'cus_mock' })),
}))

jest.mock('bcryptjs', () => ({
  hash: jest.fn(() => Promise.resolve('hashed-password')),
}))

// La registrazione è rate-limited per IP (5/h): qui testiamo la logica di
// business, il rate limiting ha i suoi test
jest.mock('@/lib/rate-limit', () => ({
  rateLimit: jest.fn(() => Promise.resolve({ success: true })),
  rateLimitByKey: jest.fn(() => Promise.resolve(true)),
}))

// Bootstrap del tenant (anno accademico, festività, serie fatture): non-fatale
// e testato a parte
jest.mock('@/lib/tenant-bootstrap', () => ({
  bootstrapTenant: jest.fn(() => Promise.resolve()),
}))

const { prisma } = require('@/lib/db')
const { sendEmail } = require('@/lib/email')

function createRequest(body: any) {
  return {
    json: () => Promise.resolve(body),
  } as any
}

describe('/api/auth/register', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    sendEmail.mockResolvedValue({ success: true })
    prisma.user.findUnique.mockResolvedValue(null)
    prisma.tenant.create.mockResolvedValue({
      id: 'tenant-1',
      name: 'Test School',
      slug: 'test-school',
    })
    prisma.user.create.mockResolvedValue({
      id: 'user-1',
      email: 'test@example.com',
      firstName: 'Mario',
      lastName: 'Rossi',
    })
    prisma.userTenant.create.mockResolvedValue({})
    prisma.verificationToken.create.mockResolvedValue({})
    prisma.tenant.update.mockResolvedValue({})
    prisma.tenant.findUnique.mockResolvedValue(null) // nessuna collisione slug di default
  })

  it('registers a valid user and creates Tenant + VerificationToken', async () => {
    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'mario@scuola.it',
      password: 'Password1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.user).toBeDefined()
    expect(data.user.email).toBe('test@example.com')
    expect(prisma.tenant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'Scuola Test' }),
      })
    )
    expect(prisma.verificationToken.create).toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalled()
  })

  // BUGFIX: lib/auth.ts normalizza sempre l'email in minuscolo prima del
  // login, ma la registrazione non lo faceva — chi digitava l'email con
  // maiuscole restava bloccato per sempre fuori ("credenziali non valide")
  // pur con password corretta, perché Postgres confronta case-sensitive.
  it('normalizza l\'email in minuscolo prima di salvarla, a prescindere dal case digitato', async () => {
    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'Mario.Rossi@Scuola.IT',
      password: 'Password1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    await POST(req)

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'mario.rossi@scuola.it' } })
    )
    expect(prisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ email: 'mario.rossi@scuola.it' }),
      })
    )
  })

  it('rejects duplicate email', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'existing-user' })

    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'existing@scuola.it',
      password: 'Password1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('Impossibile completare la registrazione')
    expect(prisma.tenant.create).not.toHaveBeenCalled()
  })

  it('rejects weak password (too short)', async () => {
    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'mario@scuola.it',
      password: 'short',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('almeno 8 caratteri')
  })

  it('rejects password without complexity requirements', async () => {
    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'mario@scuola.it',
      password: 'alllowercase1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('minuscola, una maiuscola e un numero')
  })

  it('rejects missing required fields', async () => {
    const req = createRequest({
      firstName: 'Mario',
      // missing lastName, email, password, schoolName
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('obbligatori')
  })

  it('rejects invalid email format', async () => {
    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'not-an-email',
      password: 'Password1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('email non valido')
  })

  it('registers two schools with the same name producing different slugs', async () => {
    // Simula il DB: gli slug già creati esistono per le successive findUnique
    const createdSlugs = new Set<string>()
    prisma.tenant.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve(createdSlugs.has(where?.slug) ? { id: 'tenant-existing', slug: where.slug } : null)
    )
    prisma.tenant.create.mockImplementation(({ data }: any) => {
      createdSlugs.add(data.slug)
      return Promise.resolve({ id: `tenant-${createdSlugs.size}`, name: data.name, slug: data.slug })
    })

    const first = await POST(createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'mario@scuola.it',
      password: 'Password1',
      schoolName: 'Liceo Galilei',
      role: 'admin',
    }))
    const second = await POST(createRequest({
      firstName: 'Anna',
      lastName: 'Bianchi',
      email: 'anna@altrascuola.it',
      password: 'Password1',
      schoolName: 'Liceo Galilei',
      role: 'admin',
    }))

    const firstData = await first.json()
    const secondData = await second.json()

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(firstData.user.tenant.slug).toBe('liceo-galilei')
    expect(secondData.user.tenant.slug).toBe('liceo-galilei-2')
    expect(firstData.user.tenant.slug).not.toBe(secondData.user.tenant.slug)
  })

  it('rolls back when email sending fails', async () => {
    sendEmail.mockResolvedValue({ success: false })

    const req = createRequest({
      firstName: 'Mario',
      lastName: 'Rossi',
      email: 'mario@scuola.it',
      password: 'Password1',
      schoolName: 'Scuola Test',
      role: 'admin',
    })

    const response = await POST(req)
    const data = await response.json()

    expect(response.status).toBe(500)
    expect(data.error).toContain('email di verifica')
    // Verify rollback happened
    expect(prisma.verificationToken.deleteMany).toHaveBeenCalled()
    expect(prisma.userTenant.deleteMany).toHaveBeenCalled()
    expect(prisma.user.delete).toHaveBeenCalled()
    expect(prisma.tenant.delete).toHaveBeenCalled()
  })
})
