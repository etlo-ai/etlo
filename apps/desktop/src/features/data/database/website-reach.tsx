import { TrustScreen } from '~/components/trust-screen'
import type { SourceReach } from '~/lib/engine'

type ApprovableReach = Pick<SourceReach, 'scriptHosts' | 'posts'>

export function WebsiteReach({ reach }: { reach: ApprovableReach }) {
  return (
    <>
      {asksApproval(reach) && <TrustScreen kind="approve-requests" />}
      {reach.scriptHosts.length > 0 && (
        <>
          <span className="font-medium">The site's pages will load scripts from</span>
          <ul className="flex flex-col gap-0.5 font-mono">
            {reach.scriptHosts.map((host) => (
              <li key={host}>{host}</li>
            ))}
          </ul>
        </>
      )}
      {reach.posts.length > 0 && (
        <>
          <span className="font-medium">Syncs will send these POST requests, each one only reading</span>
          <ul className="flex flex-col gap-0.5">
            {reach.posts.map((post) => (
              <li key={`${post.stream} ${post.path}`}>
                <span className="font-mono">{post.path}</span>, while reading {post.stream}: {post.reads}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  )
}

export const asksApproval = (reach: ApprovableReach) => reach.scriptHosts.length > 0 || reach.posts.length > 0

export const approvalsOf = (reach: ApprovableReach) => ({
  confirmedScriptHosts: reach.scriptHosts,
  approvedPosts: reach.posts.map(({ stream, path }) => ({ stream, path })),
})
