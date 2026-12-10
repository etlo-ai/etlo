export const TEXT_BLOCK_TYPOGRAPHY = [
  'space-y-2 text-read wrap-break-word outline-none',
  '[&_:is(h1,h2,h3,h4,h5,h6)]:mt-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_h1]:leading-7 [&_:is(h2,h3,h4,h5,h6)]:leading-6 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-[-0.01em] [&_:is(h1,h2,h3,h4,h5,h6)]:text-foreground',
  '[&_h1]:text-xl [&_h2]:text-lg [&_:is(h1,h2)]:font-heading [&_h3]:text-base [&_:is(h4,h5,h6)]:text-read',
  '[&_:is(p,li)]:text-muted-foreground [&_:is(p,li)]:leading-6 [&_p]:max-w-3xl [&_strong]:font-semibold',
  '[&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:ps-5 [&_li]:py-0.5',
  '[&_[data-type=taskList]]:list-none [&_[data-type=taskList]]:ps-0.5 [&_[data-type=taskList]>li]:flex [&_[data-type=taskList]>li]:gap-2 [&_[data-type=taskList]>li>label]:flex [&_[data-type=taskList]>li>label]:h-[1.625em] [&_[data-type=taskList]>li>label]:items-center [&_[data-type=taskList]>li>div]:flex-1',
  '[&_a]:text-link [&_a]:font-medium [&_a]:underline [&_a]:wrap-anywhere',
  '[&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:rounded-sm [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.9em]',
  '[&_pre]:bg-muted [&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre',
  '[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:italic [&_hr]:my-4 [&_img]:max-w-full [&_img]:rounded-lg',
  '[&_.tableWrapper]:my-3 [&_.tableWrapper]:overflow-x-auto [&_.tableWrapper]:rounded-md [&_.tableWrapper]:border [&_table]:w-full [&_table]:border-collapse [&_tr:not(:last-child)]:border-b',
  '[&_:is(th,td)]:px-2.5 [&_:is(th,td)]:py-1.5 [&_:is(th,td)]:text-left [&_:is(th,td)]:align-top [&_:is(th,td)]:text-xs [&_th]:bg-muted [&_th]:font-semibold [&_th]:whitespace-nowrap [&_:is(th,td)_p]:max-w-none',
  '[&.ProseMirror-focused_.ProseMirror-selectednode]:outline-ring [&.ProseMirror-focused_.ProseMirror-selectednode]:outline-2',
  '[&_.is-editor-empty:first-child]:before:text-muted-foreground [&_.is-editor-empty:first-child]:before:pointer-events-none [&_.is-editor-empty:first-child]:before:float-left [&_.is-editor-empty:first-child]:before:h-0 [&_.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]',
].join(' ')

export const TEXT_BLOCK_SURFACE =
  'min-h-10 rounded-lg -mx-1 px-1 py-2 hover:bg-subtle focus:bg-subtle cursor-text transition-colors'
