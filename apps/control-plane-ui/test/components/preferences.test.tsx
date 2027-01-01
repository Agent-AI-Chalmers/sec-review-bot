import { act, renderHook } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'

import { Preferences, usePreferences } from '../../browser/app/preferences.tsx'
import { LanguageProvider, useLanguage } from '../../browser/shared/i18n.tsx'

function renderPreferences() {
  return renderHook(() => ({ ...useLanguage(), ...usePreferences() }), {
    wrapper: ({ children }) => (
      <LanguageProvider>
        <Preferences>{children}</Preferences>
      </LanguageProvider>
    )
  }).result
}

test.each(['getItem', 'setItem'] as const)(
  'preferences still work when localStorage.%s throws',
  (method) => {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException('Storage unavailable')
    })
    const preferences = renderPreferences()
    const nextLanguage = preferences.current.language === 'zh' ? 'en' : 'zh'
    act(() => {
      preferences.current.setLanguage(nextLanguage)
      preferences.current.setAutoRefresh(false)
    })
    expect(document.documentElement.lang).toBe(nextLanguage)
    expect(preferences.current.autoRefresh).toBe(false)
  }
)

test('unsupported stored locales and themes use browser defaults', () => {
  localStorage.setItem('ui-language', 'unsupported')
  localStorage.setItem('ui-theme', 'unsupported')
  const preferences = renderPreferences()
  expect(preferences.current.language).toBe(navigator.language.startsWith('zh') ? 'zh' : 'en')
  expect(preferences.current.theme).toBe(
    matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  )
})
