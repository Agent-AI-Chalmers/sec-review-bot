import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'

export function ConsoleQueries({ children }: React.PropsWithChildren): React.JSX.Element {
  const [client] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // Operator actions must never wait for reconnect. apiPost owns idempotent retries.
          mutations: { networkMode: 'always', retry: false, gcTime: 0 },
          queries: {
            retry: false,
            networkMode: 'always',
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            gcTime: 0
          }
        }
      })
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
