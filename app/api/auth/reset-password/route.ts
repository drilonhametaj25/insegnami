import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { hashPassword } from '@/lib/auth-utils';
import { rateLimiters } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    // Rate limit: 5 requests per minute per IP
    const rateLimitResult = await rateLimiters.passwordReset(request);
    if (!rateLimitResult.success) {
      return rateLimitResult.error;
    }

    const body = await request.json();
    const { token, password } = body;
    // Normalizzata come al login (lib/auth.ts): stesso bug case-sensitivity.
    const email: string | undefined = typeof body.email === 'string' ? body.email.toLowerCase().trim() : body.email;

    // Validate input
    if (!token || !email || !password) {
      return NextResponse.json(
        { error: 'Token, email e password richiesti' },
        { status: 400 }
      );
    }

    // Validate password strength
    if (password.length < 8) {
      return NextResponse.json(
        { error: 'La password deve contenere almeno 8 caratteri' },
        { status: 400 }
      );
    }

    if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/.test(password)) {
      return NextResponse.json(
        { error: 'La password deve contenere almeno una lettera minuscola, una maiuscola e un numero' },
        { status: 400 }
      );
    }

    // Find user with valid reset token
    const user = await prisma.user.findUnique({
      where: { 
        email,
        resetToken: token,
        resetTokenExpiry: {
          gt: new Date(), // Token not expired
        },
      },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'Token non valido o scaduto' },
        { status: 400 }
      );
    }

    // Hash new password
    const hashedPassword = await hashPassword(password);

    // BUGFIX: questa route impostava emailVerified ma mai status='ACTIVE'.
    // Chi non aveva ancora mai cliccato il link di conferma (status INACTIVE,
    // es. l'email di verifica era andata persa nel periodo con l'SMTP rotto)
    // restava quindi bloccato per sempre: password nuova corretta, ma login
    // sempre "credenziali non valide" perché lo stato non diventava mai ACTIVE.
    // Solo INACTIVE viene promossa: un utente SUSPENDED da un admin non deve
    // riattivarsi da solo reimpostando la password.
    const wasInactive = user.status === 'INACTIVE';

    // Update user password and clear reset token
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetToken: null,
        resetTokenExpiry: null,
        emailVerified: new Date(), // Ensure email is verified when password is reset
        ...(wasInactive ? { status: 'ACTIVE' } : {}),
        verificationToken: wasInactive ? null : undefined,
        updatedAt: new Date(),
      },
    });

    // Stesso effetto collaterale di verify-email: attiva il tenant appena
    // sbloccato (senza, l'utente potrebbe fare login ma restare bloccato
    // dai controlli commerciali su tenant.isActive).
    if (wasInactive) {
      const userTenant = await prisma.userTenant.findFirst({
        where: { userId: user.id, role: { in: ['ADMIN', 'DIRECTOR', 'SECRETARY'] } },
      });
      if (userTenant) {
        await prisma.tenant.update({
          where: { id: userTenant.tenantId },
          data: { isActive: true },
        });
      }
    }

    // Log security event
    console.log(`Password reset successful for user: ${user.email} (ID: ${user.id})${wasInactive ? ' [attivato da INACTIVE]' : ''}`);

    return NextResponse.json({
      message: 'Password reimpostata con successo',
      success: true,
    });

  } catch (error) {
    console.error('Password reset error:', error);
    return NextResponse.json(
      { error: 'Errore interno del server' },
      { status: 500 }
    );
  }
}
