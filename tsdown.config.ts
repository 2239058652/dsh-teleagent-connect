import { defineConfig } from 'tsdown'

const CLIENT_EXTERNAL = [
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-settings-plugins',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-slots',
  'react',
  'react-dom',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    target: 'node22',
    dts: false,
    clean: true,
    outDir: 'lib',
    deps: {
      neverBundle: [
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-llm',
        '@deepseek-ai/dsh-llm-pi-ai',
        '@earendil-works/pi-ai',
      ],
    },
  },
  {
    entry: ['src/client/index.tsx'],
    format: ['cjs'],
    target: 'es2022',
    outDir: 'lib/client',
    deps: { neverBundle: CLIENT_EXTERNAL },
  },
])
