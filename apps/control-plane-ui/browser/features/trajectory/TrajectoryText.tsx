import { Code } from '@mantine/core'
import React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { markdownWithoutXmlTags } from './markdown-xml.js'

export function HighlightText({
  value,
  query
}: {
  value: string
  query: string
}): React.JSX.Element {
  const needle = query.trim()
  if (!needle) {
    return <>{value}</>
  }
  const parts = value.split(new RegExp(`(${RegExp.escape(needle)})`, 'gi'))
  return (
    <>
      {parts.map((part, index) =>
        part.toLowerCase() === needle.toLowerCase() ? <mark key={index}>{part}</mark> : part
      )}
    </>
  )
}

function highlightNode(node: React.ReactNode, query: string): React.ReactNode {
  if (typeof node === 'string') {
    return <HighlightText value={node} query={query} />
  }
  if (Array.isArray(node)) {
    return node.map((item: React.ReactNode, index) => (
      <React.Fragment key={index}>{highlightNode(item, query)}</React.Fragment>
    ))
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return React.cloneElement(node, undefined, highlightNode(node.props.children, query))
  }
  return node
}

export function HighlightedMarkdown({
  children,
  query
}: {
  children: string
  query: string
}): React.JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ node: _node, children, ...props }) => (
          <p {...props}>{highlightNode(children, query)}</p>
        ),
        li: ({ node: _node, children, ...props }) => (
          <li {...props}>{highlightNode(children, query)}</li>
        ),
        code: ({ node: _node, children, ...props }) => (
          <code {...props}>{highlightNode(children, query)}</code>
        ),
        td: ({ node: _node, children, ...props }) => (
          <td {...props}>{highlightNode(children, query)}</td>
        ),
        th: ({ node: _node, children, ...props }) => (
          <th {...props}>{highlightNode(children, query)}</th>
        )
      }}
    >
      {children}
    </ReactMarkdown>
  )
}

export function TrajectoryText({
  children,
  query,
  mode
}: {
  children: string
  query: string
  mode: string
}): React.JSX.Element {
  const rendered = React.useMemo(() => markdownWithoutXmlTags(children), [children])
  return (
    <div>
      {mode === 'source' ? (
        <Code block className="trajectory-source">
          <HighlightText value={children} query={query} />
        </Code>
      ) : (
        <div className="memory-markdown memory-markdown-full">
          <HighlightedMarkdown query={query}>{rendered}</HighlightedMarkdown>
        </div>
      )}
    </div>
  )
}
