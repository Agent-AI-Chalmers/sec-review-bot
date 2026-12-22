import react from '@vitejs/plugin-react'
import type { UserConfig } from 'vite'

import { mockApi } from './mock-api/index.js'

export default function createViteConfig(): UserConfig {
  return {
    plugins: [react(), ...(process.env.CONTROL_PLANE_UI_MOCK_API === '1' ? [mockApi()] : [])],
    build: {
      target: 'es2026',
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'editor',
                test: /node_modules[\\/](?:@codemirror|codemirror|@lezer|style-mod|w3c-keyname|crelt)[\\/]/,
                // Keep editor initialization dependencies together.
                priority: 20
              },
              {
                name: 'ui',
                test: /node_modules[\\/](?:@mantine|@floating-ui)[\\/]/,
                // Size-based splitting of this group causes initialization errors.
                priority: 10
              }
            ]
          }
        }
      }
    },
    server: { proxy: { '/api': 'http://127.0.0.1:8091' } }
  }
}
