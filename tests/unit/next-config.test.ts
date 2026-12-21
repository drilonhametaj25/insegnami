import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * BUGFIX: next.config.mjs aveva `env: { MODE: process.env.MODE || 'self-hosted' }`,
 * che forza Next.js a CONGELARE quel valore al momento della build (webpack
 * DefinePlugin) invece di leggerlo a runtime come fa lib/config.ts. Nessuna
 * pipeline di build passa MODE come build-arg Docker (è impostata solo a
 * runtime nel container), quindi ogni build produceva isSaaSMode=false in
 * produzione — /api/auth/register rispondeva sempre 403 "modalità
 * self-hosted", a prescindere da MODE=saas nell'ambiente del container.
 *
 * Caricare next.config.mjs per davvero in Jest si scontra con l'ESM di
 * next-intl/plugin (import.meta.url non risolvibile nel runtime di test),
 * quindi il controllo è testuale: basta a impedire che qualcuno reintroduca
 * una chiave `env` che congela una variabile letta altrove a runtime.
 */
describe('next.config.mjs', () => {
  it('non dichiara una chiave `env` che congeli variabili al build time', () => {
    const source = readFileSync(join(__dirname, '../../next.config.mjs'), 'utf-8');
    expect(source).not.toMatch(/\benv\s*:\s*\{/);
  });
});
