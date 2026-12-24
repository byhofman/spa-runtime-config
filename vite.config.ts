import { defineConfig } from 'vite'
import dts from 'vite-plugin-dts'

export default defineConfig({
  plugins: [
    dts({
      include: ['src'],
      exclude: ['src/**/*.test.ts'],
      bundleTypes: true,
    }),
  ],
  build: {
    lib: {
      entry: {
        'spa-runtime-config': 'src/index.ts',
        vite: 'src/vite.ts',
      },
      formats: ['es'],
    },
    rolldownOptions: {
      external: [/^node:/, 'vite'],
    },
  },
})
