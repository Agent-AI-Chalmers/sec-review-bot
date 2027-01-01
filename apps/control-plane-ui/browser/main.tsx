import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'

import { App } from './app/App.tsx'
import { Preferences } from './app/preferences.tsx'
import { LanguageProvider } from './shared/i18n.tsx'
import { ConsoleQueries } from './shared/queries.tsx'

import '@mantine/core/styles.css'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <LanguageProvider>
    <Preferences>
      <BrowserRouter>
        <ConsoleQueries>
          <App />
        </ConsoleQueries>
      </BrowserRouter>
    </Preferences>
  </LanguageProvider>
)
