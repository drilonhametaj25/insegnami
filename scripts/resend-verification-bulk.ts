/**
 * Riattivazione in blocco degli utenti rimasti INACTIVE perché l'email di
 * conferma non è MAI partita: da settembre a dicembre 2026 l'SMTP di
 * produzione (Aruba) rifiutava l'autenticazione del worker (535 "autenticazione
 * fallita"), quindi ogni verifica è finita in email_logs con status FAILED —
 * zero email consegnate. Risolto passando a Hostinger (vedi docker-compose.prod.yml
 * / .env.production.example). Questo script NON va eseguito finché quel fix
 * non è in produzione: altrimenti rigenera 98 token per email che falliranno di nuovo.
 *
 * Per ogni utente INACTIVE + emailVerified=null:
 *   - cancella il vecchio VerificationToken e ne crea uno nuovo con scadenza
 *     7 giorni (non 24h: chi ha aspettato mesi può impiegare qualche giorno
 *     a rivedere l'email)
 *   - invia un'email dedicata (si scusa del disservizio) in SMTP DIRETTO,
 *     NON tramite la coda BullMQ: la coda la svuoterebbe il worker alla
 *     velocità massima consentita dal pool SMTP, vanificando il throttle
 *     qui sotto e rischiando di sforare i limiti orari del provider email.
 *   - registra un EmailLog (sourceType='auth-recovery-bulk') per tracciare
 *     chi ha già ricevuto l'invio: un'interruzione e un rilancio dello
 *     script NON duplicano le email già spedite con successo.
 *
 *   npm run resend-verification:bulk                       # dry-run: elenca i destinatari
 *   npm run resend-verification:bulk -- --apply             # invia davvero, 30/ora
 *   npm run resend-verification:bulk -- --apply --rate 20   # invia davvero, 20/ora
 *
 * Da eseguire sul server, nel container worker (ha SMTP_* nell'ambiente):
 *   docker compose -f docker-compose.prod.yml run --rm worker \
 *     node_modules/.bin/tsx scripts/resend-verification-bulk.ts -- --apply
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { emailService } from '../lib/email';
import { escapeHtml } from '../lib/api-middleware';

const prisma = new PrismaClient();

const SOURCE_TYPE = 'auth-recovery-bulk';
const TOKEN_EXPIRY_DAYS = 7;

const APPLY = process.argv.includes('--apply');
const rateArgIdx = process.argv.indexOf('--rate');
const RATE_PER_HOUR = rateArgIdx !== -1 ? parseInt(process.argv[rateArgIdx + 1], 10) : 30;
const DELAY_MS = Math.max(1000, Math.ceil(3_600_000 / RATE_PER_HOUR));

function generateVerificationToken(): string {
  return randomBytes(32).toString('hex');
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildVerificationEmail(email: string, firstName: string, verificationUrl: string) {
  const safeFirstName = escapeHtml(firstName || 'Utente');
  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h1 style="color: #0ea5e9;">Ci scusiamo per il disservizio</h1>
      <p>Ciao ${safeFirstName},</p>
      <p>Quando ti sei registrato su InsegnaMi.pro, un problema tecnico sul nostro server email
      ha impedito la consegna del link di conferma — non per colpa tua, e non l'hai mai ricevuto.
      Il problema è stato risolto e la tua registrazione è ancora valida.</p>
      <p>Clicca sul link sottostante per confermare la tua email e attivare il tuo account:</p>
      <div style="text-align: center; margin: 30px 0;">
        <a href="${verificationUrl}" style="background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
          Conferma Email
        </a>
      </div>
      <p>Oppure copia e incolla questo link nel tuo browser:</p>
      <p style="word-break: break-all; color: #666;">${verificationUrl}</p>
      <p>Il link è valido per ${TOKEN_EXPIRY_DAYS} giorni.</p>
      <hr style="margin: 30px 0; border: none; border-top: 1px solid #eee;">
      <p style="color: #666; font-size: 12px;">
        Se non ricordi di esserti registrato su InsegnaMi.pro con l'indirizzo ${escapeHtml(email)},
        puoi ignorare questa email: nessuna azione verrà presa sul tuo account.
      </p>
    </div>
  `;
}

async function main() {
  const alreadySent = await prisma.emailLog.findMany({
    where: { sourceType: SOURCE_TYPE, status: 'SENT' },
    select: { to: true },
  });
  const alreadySentEmails = new Set(alreadySent.map((r) => r.to.toLowerCase()));

  const candidates = await prisma.user.findMany({
    where: { status: 'INACTIVE', emailVerified: null },
    select: { id: true, email: true, firstName: true },
    orderBy: { createdAt: 'asc' },
  });

  const users = candidates.filter((u) => !alreadySentEmails.has(u.email.toLowerCase()));
  const skipped = candidates.length - users.length;

  if (candidates.length === 0) {
    console.log('Nessun utente INACTIVE non verificato trovato.');
    return;
  }

  const etaMinutes = Math.ceil((users.length / RATE_PER_HOUR) * 60);
  console.log(
    `${APPLY ? 'INVIO REALE' : 'DRY-RUN (usa --apply per inviare davvero)'} — ` +
    `${users.length} da inviare (${skipped} già inviati in un run precedente, ${candidates.length} candidati totali), ` +
    `~${RATE_PER_HOUR}/ora, ~${etaMinutes} minuti stimati\n`
  );

  let sent = 0;
  let failed = 0;

  for (const user of users) {
    if (!APPLY) {
      console.log(`- ${user.email} (dry-run, nessun invio)`);
      continue;
    }

    console.log(`- ${user.email}`);
    try {
      await prisma.verificationToken.deleteMany({ where: { identifier: user.email } });
      const token = generateVerificationToken();
      await prisma.verificationToken.create({
        data: {
          identifier: user.email,
          token,
          expires: new Date(Date.now() + TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
        },
      });
      await prisma.user.update({ where: { id: user.id }, data: { verificationToken: token } });

      const verificationUrl = `${process.env.NEXTAUTH_URL}/api/auth/verify-email?token=${token}&email=${encodeURIComponent(user.email)}`;

      // SMTP diretto (useQueue=false): bypassa BullMQ apposta, per rispettare
      // il throttle di questo script invece di scaricare 98 job in coda che
      // il worker svuoterebbe alla massima velocità del pool SMTP.
      const result = await emailService.sendEmail(
        {
          to: user.email,
          subject: 'Conferma la tua email - InsegnaMi.pro',
          html: buildVerificationEmail(user.email, user.firstName, verificationUrl),
        },
        false
      );

      await prisma.emailLog.create({
        data: {
          to: user.email,
          subject: 'Conferma la tua email - InsegnaMi.pro (recupero disservizio)',
          sourceType: SOURCE_TYPE,
          status: result.success ? 'SENT' : 'FAILED',
          messageId: 'messageId' in result ? result.messageId ?? null : null,
          error: 'error' in result ? result.error ?? null : null,
          sentAt: result.success ? new Date() : null,
        },
      });

      if (result.success) {
        sent++;
        console.log('  → inviata');
      } else {
        failed++;
        console.log(`  → FALLITA: ${'error' in result ? result.error : 'errore sconosciuto'}`);
      }
    } catch (err) {
      failed++;
      console.log(`  → ERRORE: ${err instanceof Error ? err.message : String(err)}`);
    }

    await sleep(DELAY_MS);
  }

  if (APPLY) {
    console.log(`\nCompletato: ${sent} inviate, ${failed} fallite su ${users.length} tentate.`);
    if (failed > 0) {
      console.log('Rilancia lo stesso comando per ritentare solo i falliti/non ancora processati: lo script salta chi ha già un invio SENT registrato.');
    }
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Script fallito:', e?.message || e);
    await prisma.$disconnect();
    process.exit(1);
  });
