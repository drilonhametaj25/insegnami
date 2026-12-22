/**
 * Invio manuale una-tantum del promemoria "fine prova" per un singolo
 * tenant, bypassando il batch giornaliero (lib/workers/cron-scheduler.ts
 * runTrialEndingReminder): per qualche motivo non ancora chiarito quel job
 * non ha mai notificato alcuni tenant idonei (es. Panepinto, trial scaduto
 * il 22/12, mai avvisato nonostante rientrasse nella finestra "entro 3
 * giorni" sia il 20 che il 21/12). Usa lo stesso identico percorso
 * (notifyTenantAdmins → Notification in-app + email) e lo stesso
 * sourceType='trial-reminder', così il de-dup del cron lo riconosce.
 *
 *   npx tsx scripts/trigger-trial-reminder.ts <tenantId>
 */
import { prisma } from '@/lib/db';
import { notifyTenantAdmins } from '@/lib/notifications/billing-notifications';

async function main() {
  const tenantId = process.argv[2];
  if (!tenantId) {
    console.error('Uso: npx tsx scripts/trigger-trial-reminder.ts <tenantId>');
    process.exit(1);
  }

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, name: true, isActive: true, trialUntil: true },
  });

  if (!tenant) {
    console.error(`Tenant ${tenantId} non trovato.`);
    process.exit(1);
  }

  if (!tenant.isActive) {
    console.error(`Tenant ${tenant.name} è già disattivato (isActive=false): invio saltato.`);
    process.exit(1);
  }

  const endDate = tenant.trialUntil ? tenant.trialUntil.toLocaleDateString('it-IT') : 'a breve';
  console.log(`Invio promemoria fine prova a ${tenant.name} (scadenza: ${endDate})...`);

  const count = await notifyTenantAdmins(tenant.id, {
    title: `La prova termina il ${endDate}`,
    content: `Il periodo di prova di ${tenant.name} termina il ${endDate}. Attiva un piano per continuare a usare InsegnaMi.pro senza interruzioni.`,
    type: 'REMINDER',
    actionUrl: '/dashboard/billing',
    sourceType: 'trial-reminder',
    sourceId: tenant.id,
  });

  console.log(`Notificati ${count} amministratori del tenant.`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Script fallito:', e?.message || e);
    await prisma.$disconnect();
    process.exit(1);
  });
