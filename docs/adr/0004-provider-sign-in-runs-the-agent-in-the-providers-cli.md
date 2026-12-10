# ADR 0004: Provider sign-in runs in the provider's CLI

Plan-based Claude/ChatGPT turns run inside pinned, unmodified Claude Code / Codex CLIs over one engine MCP route (local mode only; Etlo never reads or stores plan credentials).

- **Not direct OAuth API calls:** Anthropic's terms forbid apps from collecting/storing/intermediating claude.ai credentials, and Codex's token-sharing is restricted to selected partners.
- **Not waiting for explicit Anthropic approval:** ships on Anthropic's legal terms allowing the unmodified Claude Code binary with the user's own sign-in; remove if Anthropic objects.
- **Quirks:** Codex cannot disable all built-ins (`apply_patch`, `exec`), so it runs in a read-only working dir with all approvals declined and its own home dir. Resumed Claude Code sessions ignore updated system prompts, so per-turn UI context rides on messages.
