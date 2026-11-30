import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    cssCodeSplit: false,
    lib: {
      entry: 'src/miniapp-editor/index.tsx',
      name: 'PrintCoreMiniappEditorBundle',
      formats: ['iife'],
      fileName: () => 'miniapp-editor.js',
    },
    outDir: '../backend/public/miniapp',
    emptyOutDir: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        assetFileNames: (assetInfo) => assetInfo.name?.endsWith('.css')
          ? 'miniapp-editor.css'
          : '[name][extname]',
      },
    },
  },
});
