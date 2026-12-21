import createNextIntlPlugin from 'next-intl/plugin';
import createMDX from '@next/mdx';
import remarkGfm from 'remark-gfm';
import rehypeSlug from 'rehype-slug';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';

const withNextIntl = createNextIntlPlugin('./i18n.ts');

const withMDX = createMDX({
  options: {
    remarkPlugins: [remarkGfm],
    rehypePlugins: [
      rehypeSlug,
      [rehypeAutolinkHeadings, { behavior: 'wrap' }],
    ],
  },
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  pageExtensions: ['js', 'jsx', 'ts', 'tsx', 'md', 'mdx'],
  // Solo dev: evita lo smontaggio delle route compilate on-demand (default 60s
  // di inattività), che in e2e locale causava ricompilazioni da 15-25s a metà
  // suite e timeout spurii. Nessun effetto su build/produzione.
  onDemandEntries: {
    maxInactiveAge: 60 * 60 * 1000,
    pagesBufferLength: 500,
  },
  experimental: {
    serverActions: {
      allowedOrigins: ["localhost:3000", "127.0.0.1:3000", "insegnami.pro", "www.insegnami.pro"],
    },
  },
  // BUGFIX: questa chiave forzava Next.js a CONGELARE process.env.MODE come
  // costante AL MOMENTO DELLA BUILD (webpack DefinePlugin), invece di
  // lasciarlo leggere a runtime come fa già lib/config.ts. Siccome nessuna
  // pipeline di build passa MODE come build-arg Docker (viene impostata solo
  // a runtime nel container, vedi docker-compose.prod.yml), ogni singola
  // build produceva lib/config.ts con MODE sempre uguale a 'self-hosted' —
  // isSaaSMode permanentemente false in produzione, a prescindere da
  // MODE=saas nell'ambiente del container. Effetto: /api/auth/register
  // rispondeva sempre 403 "Registrazione non disponibile in modalità
  // self-hosted", e le pagine di login/registrazione nascondevano il CTA
  // SaaS. MODE non serve al bundle browser (nessun componente client lo
  // legge), quindi va semplicemente rimosso da qui: resta una variabile
  // runtime normale, come DATABASE_URL o NEXTAUTH_URL.
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
      },
      {
        protocol: 'https',
        hostname: 'avatars.githubusercontent.com',
      },
      {
        protocol: 'https',
        hostname: '*.insegnami.pro',
      },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ];
  },
};

export default withNextIntl(withMDX(nextConfig));
