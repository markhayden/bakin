'use client'

/** Canonical rich-content implementation for the focused content entrypoint. */

import { useMemo, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@bakin/ui'
// Deep subpath: the patterns barrel is most of the SDK patterns bundle.
import { CopyButton } from '@bakin/ui/patterns/copy-button'
import { PluginLink } from '../navigation/plugin-link'
import { remarkManagedSections } from './markdown-document'
import { remarkComparison } from './markdown-comparison'

const VIDEO_EXT = /\.(mp4|webm|mov|m4v)(\?.*)?$/i
// Raw or percent-encoded angle brackets: a template placeholder, not a URL.
const PLACEHOLDER_URL = /%3C|%3E|[<>]/i

/** Properties available when integrating Bakin's existing routing link. */
export interface MarkdownInternalLinkProps {
  href: string
  children: ReactNode
}

/** Props for rich, safe Bakin Markdown presentation. */
export interface MarkdownContentProps {
  content: string
  /** Previous full document; adds semantic change/deletion annotations. */
  compareTo?: string
  className?: string
  /**
   * Override how a link to an app route renders. By default it is a
   * client-routed `PluginLink`, so it never reloads the shell.
   */
  renderInternalLink?: (props: MarkdownInternalLinkProps) => ReactNode
}

function nodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (typeof node === 'object' && 'props' in (node as Record<string, unknown>)) {
    return nodeText((node as { props?: { children?: unknown } }).props?.children)
  }
  return ''
}

function languageOf(className: string | undefined): string | null {
  return /language-([\w+-]+)/.exec(className ?? '')?.[1] ?? null
}

/**
 * Fenced-code frame for rehype-highlight output. The kit `CodeBlock` takes a
 * plain string and tokenizes JSON only, so it cannot host the highlighter's
 * per-language element children; the copy action is the kit's `CopyButton`.
 */
function FencedCode({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children
  const codeProps = child && typeof child === 'object' && 'props' in child
    ? (child as { props: { className?: string; children?: unknown } }).props
    : undefined
  const language = languageOf(codeProps?.className)
  const raw = nodeText(codeProps?.children).replace(/\n$/, '')

  return (
    <div data-md-code="" className="my-bakin-4 min-w-0 overflow-hidden rounded-bakin-surface border border-bakin-border-subtle bg-bakin-canvas-default">
      <div className="flex min-h-bakin-8 items-center justify-between gap-bakin-2 border-b border-bakin-border-subtle bg-bakin-surface-default px-bakin-3 py-bakin-1">
        <span className="truncate font-bakin-typography-family-mono [font-size:var(--bakin-typography-size-meta)] uppercase tracking-wider text-bakin-text-muted">
          {language ?? 'text'}
        </span>
        <CopyButton text={raw} label="Copy code" className="shrink-0" />
      </div>
      <pre className="m-0 max-w-full overflow-x-auto p-bakin-4 font-bakin-typography-family-mono [font-size:var(--bakin-typography-size-body)] leading-relaxed text-bakin-text-primary">
        {children}
      </pre>
    </div>
  )
}

function MediaImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const url = typeof src === 'string' ? src : ''
  if (!url) return null
  // Agent-authored markdown often carries template placeholders like
  // ![Taco](/api/assets/<assetId>). Angle brackets — raw or percent-encoded
  // by the markdown URL transform — are never valid in a real URL, so the
  // request is doomed (404 + console noise). Keep the reference legible as
  // text instead of firing it.
  if (PLACEHOLDER_URL.test(url)) {
    let display = url
    try {
      display = decodeURIComponent(url)
    } catch { /* undecodable — show the raw src */ }
    return <code>{alt?.trim() || 'Image'} — {display}</code>
  }
  if (VIDEO_EXT.test(url)) {
    return <video src={url} controls className="my-bakin-3 max-h-96 max-w-full rounded-bakin-surface border border-bakin-border-subtle" />
  }

  const label = alt?.trim() || 'Image'
  return (
    <Dialog>
      <DialogTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label={`Open ${label} preview`}
            className="my-bakin-3 h-auto max-w-full rounded-bakin-surface p-0"
          />
        )}
      >
        <img
          src={url}
          alt={alt ?? ''}
          loading="lazy"
          className="max-h-80 max-w-full rounded-bakin-surface border border-bakin-border-subtle object-contain"
        />
      </DialogTrigger>
      <DialogContent
        data-md-lightbox=""
        closeLabel="Close image preview"
        className="w-auto max-w-5xl overflow-hidden bg-bakin-canvas-default p-bakin-3"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{label} preview</DialogTitle>
          <DialogDescription>Expanded image preview.</DialogDescription>
        </DialogHeader>
        <img src={url} alt={alt ?? ''} className="max-h-full max-w-full rounded-bakin-surface object-contain" />
      </DialogContent>
    </Dialog>
  )
}

function SafeAnchor({
  href,
  children,
  renderInternalLink,
}: MarkdownInternalLinkProps & Pick<MarkdownContentProps, 'renderInternalLink'>) {
  const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)
  if (external) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  if (renderInternalLink) return renderInternalLink({ href, children })
  // An app route navigates in-app: a plain anchor would reload the whole
  // shell. Server endpoints (`/api/…` — a file, a download) and in-page
  // anchors are not client routes and stay ordinary links.
  if (href.startsWith('/') && !href.startsWith('/api/')) return <PluginLink to={href}>{children}</PluginLink>
  return <a href={href}>{children}</a>
}

/** Schemes that run or read something in the page or on the machine, however they are written. Never a link. */
const BLOCKED_LINK_SCHEMES = new Set(['javascript', 'vbscript', 'data', 'file', 'blob'])

/**
 * Which URLs survive. Everything the renderer keeps by default (http, https,
 * mailto, relative paths…), and, for a link only, a link into an app on the
 * reader's machine (`someapp://…`): an agent that made something in a
 * connected app hands back that kind of link, and the default would blank it.
 * The `//` form is required and the blocked schemes stay blocked, so nothing
 * that executes gets through; images and other sources keep the default.
 */
const keepAppLinks: UrlTransform = (url, key, node) => {
  const kept = defaultUrlTransform(url)
  if (kept || key !== 'href' || node.tagName !== 'a') return kept
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase()
  return scheme && !BLOCKED_LINK_SCHEMES.has(scheme) ? url : ''
}

function MarkdownBody({ content, compareTo, renderInternalLink }: MarkdownContentProps) {
  const components = useMemo<Components>(() => ({
    pre: ({ children }) => <FencedCode>{children}</FencedCode>,
    img: ({ src, alt }) => <MediaImage src={src} alt={alt} />,
    a: ({ href = '', children }) => (
      <SafeAnchor href={href} renderInternalLink={renderInternalLink}>{children}</SafeAnchor>
    ),
    table: ({ children, ...props }) => (
      <div data-md-table="" className="my-bakin-4 max-w-full overflow-x-auto rounded-bakin-surface border border-bakin-border-subtle">
        <table {...props}>{children}</table>
      </div>
    ),
    input: ({ type, checked, disabled }) => type === 'checkbox' ? (
      <Checkbox
        checked={Boolean(checked)}
        disabled={disabled}
        aria-label={checked ? 'Completed checklist item' : 'Incomplete checklist item'}
      />
    ) : null,
  }), [renderInternalLink])

  if (!content.trim() && compareTo === undefined) return null
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm, [remarkComparison, compareTo], remarkManagedSections]} rehypePlugins={[rehypeHighlight]} components={components} urlTransform={keepAppLinks}>
      {content}
    </ReactMarkdown>
  )
}

const markdownClasses = 'min-w-0 font-bakin-typography-family-ui [font-size:var(--bakin-typography-size-body)] leading-relaxed text-bakin-text-muted'

/** Rich GFM, code, media, and managed-section presentation for Bakin content. */
export function MarkdownContent({ content, compareTo, className, renderInternalLink }: MarkdownContentProps) {
  return (
    <div data-markdown-content="" className={`${markdownClasses} ${className ?? ''}`}>
      <MarkdownBody content={content} compareTo={compareTo} renderInternalLink={renderInternalLink} />
    </div>
  )
}
