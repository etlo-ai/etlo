# Security Policy

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/etlo-ai/etlo/security/advisories/new). Include steps to reproduce, the affected area (engine, desktop shell, connector SDK, or community worker), and any relevant logs with secrets redacted.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security architecture

Executable security refusal probes and boundary invariants (DuckDB sandboxing, credential masking, SSRF/DNS-pinning protections, MCP authentication, and desktop isolation) live under `packages/engine/src/security/`.
