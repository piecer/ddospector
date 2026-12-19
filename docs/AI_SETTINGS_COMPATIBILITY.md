# AI-02 configuration text compatibility

Companion clarification to `AI_SETTINGS_CONTRACT.md`. Current writes and historical reads use deliberately different languages.

## Current-write and runtime language

- AI profile-name comparison is Python 3.12 / Unicode 15.0.0 full casefold. Browser comparison uses the generated complete nonidentity mapping; stored/displayed text is never normalized.
- Name/model limits count Unicode scalars and exclude the producer's Unicode 15.0.0 `Cc`, `Cf`, `Cs` and `str.isspace` boundary characters.
- A new nonempty Base URL must satisfy the current IDNA2008/UTS #46 metadata grammar and be byte-identical to `str(httpx2.URL(value))`, the actual transport representation. This requires canonical scheme/host/port bytes, already percent-encoded non-ASCII host/path text, valid percent escapes and no literal or percent-encoded dot-segment aliases.
- Current admission still rejects credentials/userinfo, query, fragment, backslash, whitespace/control text, malformed address/port syntax, IPv4 shorthand and leading-zero IPv4 forms.
- Saving performs no DNS or connection. An admitted probe or inference may contact only a current canonical endpoint under its separate process authority, exact settings revision, profile/credential allowlist and request lifecycle contract.
- The browser mirrors this current subset without using WHATWG host reinterpretation for numeric/hex-looking DNS labels. Differential tests compare current `profileIssue` admission with actual TestClient PUT results.

## Historical read-only language

- Persisted UI-01 values may use the older IDNA2003/Nameprep producer language. Readback accepts IDNA2008 first and then the historical IDNA2003 fallback so an existing workspace remains inspectable.
- Historical literal Unicode host/path bytes and other transport-normalized URLs are returned unchanged on GET. Readback does not write or silently canonicalize them.
- A historical noncanonical value cannot be republished through a current PUT and cannot be used by probe or inference. The operator must review it and save an explicit current transport-canonical replacement.
- Historical acceptance is tested separately from fresh-current-PUT acceptance. A historical fixture is never evidence that the same bytes are valid for a new profile.

## Reproducibility

- Table generation and byte-freshness checks run through the project `.venv/bin/python` (Python 3.12 / Unicode 15.0.0). Wrong runtime versions fail rather than regenerating different semantics.
- Closed field sets/types, profile cap, revision/CAS, strict response parsing and immutable effect receipts remain independent gates.
- Node/jsdom differential tests prove producer/client grammar parity. Chromium and full Playwright parity remain separate release gates.
