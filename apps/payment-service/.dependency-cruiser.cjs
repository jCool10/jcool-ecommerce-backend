module.exports = {
  forbidden: [
    {
      name: 'row-ids-come-from-the-port',
      severity: 'error',
      comment: 'Only the module that binds ID_GENERATOR names the generator behind it, so a spec can always decide the ids.',
      from: { path: '^src/', pathNot: '/identity\\.module\\.ts$' },
      to: { path: '^node_modules/@jcool/platform/dist/identity/' },
    },
    {
      name: 'runtime-never-loads-contract-cases',
      severity: 'error',
      comment: 'The shared case table and its HTTP driver are test code.',
      from: { path: '^src/', pathNot: '\\.spec\\.ts$' },
      to: { path: '^node_modules/@jcool/internal-contracts/dist/testing' },
    },
    {
      name: 'domain-is-pure',
      severity: 'error',
      comment: 'The domain layer must not depend on frameworks, the DB, or outer layers.',
      from: { path: '^src/modules/[^/]+/domain/' },
      to: {
        path: 'node_modules/(@nestjs|drizzle-orm|pg|stripe)/|^src/modules/[^/]+/(application|infrastructure|interface)/',
      },
    },
    {
      name: 'application-no-infra',
      severity: 'error',
      comment: 'Adapters (infrastructure) and controllers (interface) are wired in via DI, never imported.',
      from: { path: '^src/modules/[^/]+/application/' },
      to: { path: '^src/modules/[^/]+/(infrastructure|interface)/' },
    },
    {
      name: 'app-domain-telemetry-free',
      severity: 'error',
      comment: 'domain/application reach observability only through the pure metrics port.',
      from: { path: '^src/modules/[^/]+/(domain|application)/' },
      to: {
        path: 'node_modules/(@opentelemetry|@sentry|pino|nestjs-pino|prom-client)/|^node_modules/@jcool/platform/dist/observability/',
      },
    },
    {
      name: 'messaging-port-only-from-core',
      severity: 'error',
      comment:
        'domain/application may reach messaging only through its pure port; the package root pulls bullmq, the Drizzle adapter and @opentelemetry/api.',
      from: { path: '^src/modules/[^/]+/(domain|application)/' },
      to: {
        path: '^node_modules/@jcool/messaging/',
        pathNot: '^node_modules/@jcool/messaging/dist/outbox-port\\.',
      },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'Dead file — nothing imports it and it imports nothing.',
      from: {
        orphan: true,
        pathNot: [
          '\\.(spec|test)\\.ts$',
          '\\.d\\.ts$',
          '(^|/)main\\.ts$',
          '(^|/)instrumentation\\.ts$',
          '(^|/)migrate(-cli)?\\.ts$',
          '\\.module\\.ts$',
          '(^|/)index\\.ts$',
        ],
      },
      to: {},
    },
    {
      name: 'no-reach-outside-package',
      severity: 'error',
      comment: 'Another package or app is reached through its published name, never a relative path out of this one.',
      from: {},
      to: { path: '^\\.\\./' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // Keeps workspace links under node_modules/@jcool, so only a genuine escape resolves to ../
    preserveSymlinks: true,
    // Workspace packages publish only `exports`, keyed on `default`, which the resolver skips unless named.
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['require', 'node', 'default'] },
    tsConfig: { fileName: './tsconfig.json' },
    tsPreCompilationDeps: true,
    exclude: {
      // @jcool packages stay in the graph so rules can match edges into them.
      path: 'node_modules/(?!@jcool/)|^src/database/migrations/',
    },
  },
};
