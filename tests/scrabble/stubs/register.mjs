// Lets worker code load under Node: `cloudflare:workers` resolves to a stub, and .gz data imports to empty data.
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
      export async function resolve(specifier, context, next) {
        if (specifier === 'cloudflare:workers') {
          return { url: ${JSON.stringify(new URL('./cloudflare-workers.mjs', import.meta.url).href)}, shortCircuit: true };
        }
        return next(specifier, context);
      }
      // Wrangler bundles .gz imports as binary data; here an empty buffer is enough
      export async function load(url, context, next) {
        if (url.endsWith('.gz')) return { format: 'module', source: 'export default new ArrayBuffer(0);', shortCircuit: true };
        return next(url, context);
      }
    `),
);
