import type { ComponentProps } from 'react'
import { Streamdown, useIsCodeFenceIncomplete, type ExtraProps } from 'streamdown'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'

function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
  const incomplete = useIsCodeFenceIncomplete()
  const lines = useHighlightedCode(code, language)
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{language || 'text'}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} disabled={incomplete} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function MarkdownCode({ node: _, className, children, ...props }: ComponentProps<'code'> & ExtraProps) {
  // Streamdown: its pre marks the fenced code inside it with data-block; inline code comes without.
  if (!('data-block' in props)) {
    return (
      <code className="bg-muted rounded-sm px-1 py-0.5 font-mono text-[0.9em]" {...props}>
        {children}
      </code>
    )
  }
  return (
    <MarkdownCodeBlock
      code={typeof children === 'string' ? children : ''}
      language={/language-(\S+)/.exec(className ?? '')?.[1] ?? ''}
    />
  )
}

const components = { code: MarkdownCode }

// Streamdown: each element carries its own classes, sized for a text-base page (h1 text-3xl, cells text-sm);
// the descendant selectors here outrank them.
const chatScale = [
  'etlo-markdown space-y-3',
  '[&_:is(h1,h2,h3,h4,h5,h6)]:mt-4 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1.5 [&_:is(h1,h2,h3,h4,h5,h6)]:leading-snug [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold',
  '[&_h1]:text-[1.25em] [&_h2]:text-[1.125em] [&_h3]:text-[1.05em] [&_:is(h4,h5,h6)]:text-[1em]',
  '[&_li]:py-0.5 [&_li_:is(ul,ol)]:pl-4',
  '[&_:is(th,td)]:px-3 [&_:is(th,td)]:py-1.5 [&_:is(th,td)]:text-xs [&_th]:font-medium [&_th]:text-muted-foreground',
  '[&_[data-streamdown=table-wrapper]]:my-3 [&_blockquote]:my-3 [&_blockquote]:pl-3 [&_blockquote]:border-l-2 [&_hr]:my-4',
  '[&_:is(sup,sub)]:text-[0.75em]',
].join(' ')

export function Markdown({ children, streaming = false }: { children: string; streaming?: boolean }) {
  return (
    <Streamdown className={chatScale} controls={false} components={components} isAnimating={streaming}>
      {children}
    </Streamdown>
  )
}
