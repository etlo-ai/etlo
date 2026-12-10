# On a provider sign-in, the agent runs in the provider's own CLI

With an API key the engine runs the agent's tool loop itself; with a provider sign-in (Claude or ChatGPT plan) the
loop runs in a pinned, unmodified build of the provider's own CLI (Claude Code or Codex) with built-in tools disabled
where the CLI allows, calling Etlo's tools over one engine MCP route with a per-turn token. That token binds each tool
call to the caller's principal and turn so permissions, refusals and project history entries behave identically to
API-key turns. Etlo never reads, stores or relays the plan's credentials, and offers provider sign-in in local mode
only because a plan belongs to one person.

## Considered options

- **Calling the provider's API directly with the plan's OAuth token**: Anthropic's terms forbid apps from collecting,
  storing or intermediating claude.ai credentials, and Codex's token-sharing contract is restricted to selected
  partners.
- **Provider-specific tool bridges** (in-process MCP for Claude, dynamic tools for Codex): two bridges to keep in
  parity, with Codex's dynamic tools still experimental. One engine MCP route serves both CLIs and any future one.
- **Holding Claude sign-in back until explicit Anthropic approval**: the Agent SDK overview restricts third-party
  claude.ai login while Anthropic's legal terms allow running the unmodified Claude Code binary with each user's own
  sign-in. We ship on the second reading and will remove it if Anthropic objects.

## Consequences

- Codex cannot drop all built-in tools (including `apply_patch`, and `exec` on code-mode models), so Codex turns run
  in a read-only sandboxed working folder and the engine declines every approval request it makes.
- Codex gets its own home directory under Etlo's data because its login and user MCP server config share a folder,
  while Claude shares the terminal login with user settings disabled.
- A resumed CLI session keeps its original system prompt (Claude Code ignores a new one), so per-turn UI context rides
  on messages rather than the system prompt, and switching providers, modes or system instructions starts a new session
  from the thread's transcript.
