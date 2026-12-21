import { NextRequest, NextResponse } from 'next/server';
import { getAuth, isAdminRole } from '@/lib/auth';
import { prisma } from '@/lib/db';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { parsePaginationParams, withBodySizeLimit } from '@/lib/api-middleware';
import { ensureProfileForRole } from '@/lib/user-profile-sync';
import { blockIfTenantInaccessible } from '@/lib/tenant-guard';

// BUG-033 fix: Use Zod for email validation
const emailSchema = z.string().email('Email non valida');

// GET /api/users - List users with pagination and filtering
export async function GET(request: NextRequest) {
  try {
    const session = await getAuth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Non autorizzato' }, { status: 401 });
    }

    const blocked = await blockIfTenantInaccessible(session);
    if (blocked) return blocked;

    // Only ADMIN and SUPERADMIN can list users
    if (!isAdminRole(session.user.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    // BUG-031 fix: Enforce pagination limits
    const { page, limit, skip } = parsePaginationParams(searchParams);
    const search = searchParams.get('search') || '';
    const role = searchParams.get('role') || '';
    const status = searchParams.get('status') || '';

    // Build where clause
    const where: any = {};
    
    // Tenant scoping (except for SUPERADMIN)
    if (session.user.role !== 'SUPERADMIN') {
      where.tenants = {
        some: {
          tenantId: session.user.tenantId,
        },
      };
    }

    // Search filter
    if (search) {
      where.OR = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    // Status filter
    if (status) {
      where.status = status;
    }

    // Role filter (through UserTenant)
    if (role) {
      where.tenants = {
        some: {
          ...where.tenants?.some,
          role: role,
        },
      };
    }

    // Get users with pagination
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        include: {
          tenants: {
            include: {
              tenant: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    // Transform users for response
    const transformedUsers = users.map(user => ({
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      avatar: user.avatar,
      status: user.status,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastLogin: user.lastLogin,
      tenants: user.tenants.map(ut => ({
        tenantId: ut.tenantId,
        tenantName: ut.tenant.name,
        role: ut.role,
        permissions: ut.permissions,
      })),
    }));

    return NextResponse.json({
      users: transformedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });

  } catch (error) {
    console.error('Users GET error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// POST /api/users - Create new user
export async function POST(request: NextRequest) {
  try {
    // BUG-029 fix: Check payload size
    const sizeCheck = await withBodySizeLimit(request);
    if (sizeCheck) return sizeCheck;

    const session = await getAuth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Non autorizzato' }, { status: 401 });
    }

    const blocked = await blockIfTenantInaccessible(session);
    if (blocked) return blocked;

    // Only ADMIN and SUPERADMIN can create users
    if (!isAdminRole(session.user.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await request.json();
    const {
      password,
      firstName,
      lastName,
      phone,
      role,
      tenantId
    } = body;
    // BUGFIX: come il login (lib/auth.ts), normalizza in minuscolo — altrimenti
    // l'utente creato dall'admin con un'email digitata con maiuscole non
    // riesce più a fare login (Postgres è case-sensitive).
    const email = typeof body.email === 'string' ? body.email.toLowerCase().trim() : body.email;

    // Validate required fields
    if (!email || !password || !firstName || !lastName || !role) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      );
    }

    // BUG-033 fix: Use Zod for email validation
    try {
      emailSchema.parse(email);
    } catch {
      return NextResponse.json(
        { error: 'Email non valida' },
        { status: 400 }
      );
    }

    // Validate password strength
    if (password.length < 8) {
      return NextResponse.json(
        { error: 'Password must be at least 8 characters' },
        { status: 400 }
      );
    }

    // Validate role (allineata alla PUT: include DIRECTOR e SECRETARY)
    const validRoles = ['ADMIN', 'DIRECTOR', 'SECRETARY', 'TEACHER', 'STUDENT', 'PARENT'];
    if (session.user.role === 'SUPERADMIN') {
      validRoles.push('SUPERADMIN');
    }
    if (!validRoles.includes(role)) {
      return NextResponse.json(
        { error: 'Invalid role' },
        { status: 400 }
      );
    }

    // Determine target tenant
    let targetTenantId = tenantId;
    if (session.user.role !== 'SUPERADMIN') {
      targetTenantId = session.user.tenantId; // Force current tenant
    }

    if (!targetTenantId) {
      return NextResponse.json(
        { error: 'Tenant ID required' },
        { status: 400 }
      );
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    // BUG-049 fix: Generic error message to prevent user enumeration
    if (existingUser) {
      return NextResponse.json(
        { error: 'Impossibile creare utente. Verifica i dati e riprova.' },
        { status: 400 }
      );
    }

    // Verify tenant exists
    const tenant = await prisma.tenant.findUnique({
      where: { id: targetTenantId },
    });

    if (!tenant) {
      return NextResponse.json(
        { error: 'Tenant not found' },
        { status: 404 }
      );
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 12);

    // Create user, user-tenant relationship, AND role-specific profile in
    // a single transaction. Without the profile sync, creating a STUDENT or
    // TEACHER from /dashboard/users would leave the role-specific list views
    // empty — the bug that prompted this whole code path.
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          password: hashedPassword,
          firstName,
          lastName,
          phone: phone || null,
          status: 'ACTIVE',
          emailVerified: new Date(), // Auto-verify for admin-created users
        },
      });

      await tx.userTenant.create({
        data: {
          userId: user.id,
          tenantId: targetTenantId,
          role,
          permissions: {},
        },
      });

      // Auto-create the matching Student/Teacher profile so the user shows
      // up in /dashboard/students or /dashboard/teachers immediately.
      // No-op for ADMIN/DIRECTOR/SECRETARY/PARENT/SUPERADMIN.
      const profile = await ensureProfileForRole(tx, {
        userId: user.id,
        tenantId: targetTenantId,
        role,
      });

      return { user, profile };
    });

    const { user, profile } = result;

    // Return created user (without password) plus profile-sync outcome so
    // the UI can navigate the admin straight to /dashboard/students/[id]
    // or /dashboard/teachers/[id] when applicable.
    const responseUser = {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      avatar: user.avatar,
      status: user.status,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
      role,
      tenantId: targetTenantId,
      studentId: profile.studentId,
      teacherId: profile.teacherId,
    };

    return NextResponse.json({
      message: 'User created successfully',
      user: responseUser,
    });

  } catch (error) {
    console.error('Users POST error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
