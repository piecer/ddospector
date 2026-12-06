# AI-02 verification scope

AI-02 adds model configuration drafts, not model execution. The original `PLAN.md`, historical plans and UI-01 verification record remain unchanged.

## Reproduce

From the project root after `make setup` and installation of the locked Playwright Chromium:

```sh
make test
make lint
make build
make test-e2e
```

Both Python and Node dependencies are needed for frontend tests: the Unicode/URL differential tests invoke the actual project Python 3.12 producer, not system Python. Generated-data freshness is included in canonical UI tests and can also be checked with:

```sh
.venv/bin/python web/src/pages/ai-settings/tools/generate_unicode.py --check
```

## Independent acceptance

- Backend: 642 canonical API cases plus 210 separate independent storage, validation, migration, concurrency, uncertain-outcome and execution-denial probes. All passed.
- Final frontend corrective review: 642 API cases, 256 UI cases and 73 Chromium cases, plus lint/typecheck/build. No failed, skipped or flaky browser cases.
- Separate independent producer-to-Chromium checks covered all 1,114,112 code points for fold/text parity, 23,722 IDNA hosts, 26,228 URLs, 362 producer-response cases, 30 response mutations, four historical responses and seven fresh real API/browser scenarios. No mismatches were observed. Finite multi-character corpora are not an exhaustive proof for every possible string.
- The independent frontend review preserved all 144 frozen source files. Its separate Python imports and browser requests were bound to that candidate, without Origin rewriting or product/test/config edits.

Reports and original RED evidence are retained under `.hermes/artifacts/ai-02/reviews/`. Final frontend acceptance is `frontend-cycle1-deleg_ad19cfd2/evidence/frontend-cycle1-acceptance.json`. Source-bound logs and subsequent active-tree verification are separate from inherited candidate evidence.

## Repaired blockers

- AI02-FE-01: native browser URL parsing rejected valid stored numeric/hex-looking DNS labels and some IDNA metadata. The UI now uses the supported producer's deterministic metadata grammar and retains original values.
- AI02-FE-02: a casefold exception table with browser-native lowercase fallback collapsed names the producer considered distinct. Complete pinned fold data with identity fallback fixes this; control/whitespace and IDNA tables are generated and freshness-checked too.
- AI action denial is classified before semantic JSON parsing, so bounded malformed bodies cannot bypass the fixed no-execution response. Storage, credential-value lookup, DNS and outbound operations remain absent from these denial paths.

## Browser and integration coverage

The real API-backed browser suite covers 15 routes, English/Korean, profile create/edit/default/agent binding/reload/delete, all three protocols, advanced and retry fields, closed validation, revision conflicts, unknown save outcomes, explicit recovery, stale/loading mutation locks, late settlements, keyboard focus, responsive layouts and automated accessibility. It retains the UI-01 workflows and modal-lifecycle regressions.

Browser tests use their own API/UI on 5182/5175 and fresh scratch state. They must not seed the development API on 5180. The final development-page check is read-only, with mutations/external requests blocked, and compares workspace/settings before and after.

The authoritative active-tree verdict, final source manifest, per-command exits, browser collection and screenshots are in `.hermes/artifacts/ai-02/final/verification.json` and adjacent evidence. Do not infer active integration or deployment success solely from an independent candidate PASS. The final manifest records the documentation-only closeout delta separately from reviewed runtime/test bytes.

## Limits

Profiles remain untested local drafts. API-key values, connection/completion tests, model
discovery, provider activation, failover execution, MCP connection, equipment control and LIVE
traffic are unavailable by default. Connection tests and model discovery become reachable only
under the exact operator authority described in `AI_SETTINGS_CONTRACT.md` ("Admitted outbound
probe"), and that authority permits one bounded request per call — it adds no execution, no
storage write and no health claim. Retry settings are stored policy, not an implemented retry
engine. No production authentication, encryption, multiprocess-store, physical-device or human
screen-reader acceptance is claimed. Existing draft data is not test data and must be preserved.

## Admitted outbound probe (2026-12-05)

Before any probe path existed, the live development API answered `401 authentication_error` for the
stored profile, which is the direct evidence that no credential path was implemented, and the probe
routes answered `409 AI_CONNECTION_NOT_AVAILABLE`. The capability was not silently widened: a new
explicit operator authority (`DDOSPECTOR_AI_OUTBOUND=1`, exact value only) admits one bounded
request per call, and the boundary still denies both routes when that authority is absent.

Test-first implementation: `tests/api/test_ai_probe.py` plus the chat-transport credential tests,
475 focused api+chat tests passed on 2026-12-05; the three added control tests (exact named flag,
invalid value stays denied on the request path, cap enforced during transfer) pass with the chat
transport suite, 37 passed on 2026-12-06. An independent review of this path found three gaps and
they were fixed: the legacy `AIDDOS_AI_OUTBOUND` fallback could admit the path, the 65536-byte cap
was checked only after the body was complete, and the settings page enabled probe actions before any
authority read. Now only `DDOSPECTOR_AI_OUTBOUND` admits, the cap is enforced while streaming, and the
page keeps probe actions locked until an explicit read reports the authority open (`Read probe
authority`); `Draft / Not tested` wording is unchanged and no probe result is stored as profile state.
`AISettingsPage.test.tsx` 45/45 with the locked-before-read assertion.

Producer-pinned receipts were regenerated by genuine capture from these bytes, not adjusted:
the normal-wire capture and the chat all-variant capture are recorded in
`NORMAL_WIRE_VERIFICATION.md` and `STATUS.md`. The chat bundle is the canonical assembly of the
2026-12-06 capture at `/home1/piecer/ddospector-evidence/chat-https-origin-v11`: 107 producer pins,
captured rows `agent 20 / target 22 / skill 23`, nine synthetic provider requests, zero real-model
requests, `source_pre == source_post`, source SHA-256
`3c9f0e361c32d446544da7c36aa5e77f80dda78ea9e199e1153b12a6c3d64792`, bundle SHA-256
`d072fa1e7eec805db2c196ea72ddcdecc228a3c82965db7d94aa72bd38e53a74`; every pin and file mode was
re-checked against the live tree before the test expectations were changed. Pinned source files are
recorded at mode 644 — three files had been left 755 by tooling, which a clean checkout cannot
reproduce, so the modes were canonicalized and the receipt was recaptured. Superseded chat captures
(chat-https-origin-v4, v6, v9 and v10) are kept unedited.

No inference, no credential-value storage or logging, and no health claim are produced by the probe.

No commit or push is part of AI-02 implementation acceptance.
