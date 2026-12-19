import { readdirSync } from 'node:fs';
import { build } from 'esbuild';

/**
 * Tests run in Node, while `agents/mcp` imports two Cloudflare-only modules at
 * load time. They are not used by the stateless MCP handler path the tests
 * exercise, so the bundle gets empty stand-ins.
 */
const cloudflareStub = {
    name: 'cloudflare-stub',
    setup(build) {
        build.onResolve({ filter: /^cloudflare:(email|workers)$/ }, (args) => ({
            path: args.path,
            namespace: 'cloudflare-stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'cloudflare-stub' }, (args) => ({
            contents: args.path === 'cloudflare:email'
                ? 'export class EmailMessage {}'
                : 'export class DurableObject {} export const env = {};',
            loader: 'js',
        }));
    },
};

await build({
    entryPoints: readdirSync('test').filter((name) => name.endsWith('.test.ts')).map((name) => `test/${name}`),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    outdir: '.test-build',
    logLevel: 'warning',
    plugins: [cloudflareStub],
});
