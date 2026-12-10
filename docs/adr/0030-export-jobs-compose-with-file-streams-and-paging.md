# Export jobs compose with file streams and paging; ZIPs spool to disk; stream scripts stream files through a `file` generator

A declarative stream may declare an **export job** (`export`), an optional prepare phase (`create` → `poll`) that
resolves an asynchronous API job and exposes its result to the stream's normal read phase (`file` or `path` +
`pagination`). Composable file streaming (`ZIP` → `gzip` → `jsonl` | `csv` | `xml` | `json_array`, across one or
many download URLs) runs inside Etlo's file reader, spooling ZIP archives to a size-capped temp file in the
connector subprocess rather than attempting pure forward-pass ZIP parsing. Project-only **stream scripts** gain an
async generator `file(url, options)` helper that streams parsed pages through the exact same reader instead of
returning raw bytes.

We chose a composable prepare phase over a monolithic async retriever because real APIs split across three shapes
that share the same create-and-poll lifecycle: two-step file exports (poll returns download URLs directly, as in
Bing Ads, Pinterest and Amazon Ads), three-step file exports (poll returns a document id that a `GET` resolves to a
pre-signed URL, as in Amazon Seller Partner), and export-then-paginate JSON APIs. Treating `export` as a prepare
phase ahead of `path` and `file` covers all three without duplicating `file`, `pagination` or `records` inside a
second retriever type.

We spool ZIP files to a temporary file (capped at 2 GB compressed, 10 GB total uncompressed across entries, and
10,000 entries, cleaned up on exit or abort) because ZIP's Central Directory lives at the end of the archive and
server-streamed exports routinely use data descriptors that break forward-only streaming readers. Spooling keeps
RAM usage flat and guarantees full ZIP/ZIP64 compatibility while protecting disk and memory from ZIP bombs.

We expose `file(url, options)` to stream scripts as an async generator yielding parsed pages (`yield* file(...)` or
`for await`) so bespoke export flows (such as Amazon Ads' HTTP 425 duplicate-report lookup or Amazon Seller
Partner's gzipped error-document inspection) never hold multi-hundred-megabyte payloads in JavaScript memory and
never bypass host checks, origin-scoped auth, URL query-string redaction or archive caps.

## Considered options

- **Monolithic `AsyncRetriever` component**: duplicates file formats, download URL resolution, multi-file handling
  and pagination inside a second retriever, and still struggles with three-step document resolution.
- **Pure forward-pass ZIP streaming**: avoids temp disk I/O, but fails or misreads streaming server-generated ZIPs
  with data descriptors and ZIP64 headers.
- **Raw `fetchBytes` / `ArrayBuffer` in stream scripts**: forces every script to bundle its own CSV/XML/ZIP logic,
  loads large exports into heap memory, and widens the script interface away from ADR 0015's narrow boundary.
- **Requiring an approval screen for every `export.create` POST**: adds trust-screen friction to the 95% of
  ephemeral self-expiring report APIs; instead, ephemeral export POSTs run as reads, while persistent account
  mutations still require explicit user approval (`docs/security.md`).

## Consequences

- Standard export jobs and all five file formats (`jsonl`, `csv`, `xml`, `json_array`, plus `zip`/`gzip` and
  multi-URL downloads) are pure data and publishable to the community.
- Export jobs report `waitingUntil` during polling (never tripped by the 10-minute stall watchdog), checkpoint
  in-flight job ids with a TTL per partition/window so interrupted syncs resume polling instead of creating
  duplicate jobs, and re-run the resolve or poll step once on a pre-first-byte `401`/`403` expired download URL.
- Both `export` and `file` remain HTTP-transport only (refused on browser transport).
- XML streaming disables DTDs and external entities (blocking XXE and billion-laughs attacks) and enforces a 16 MB
  single-record cap matching JSONL.
