# Native Agent / Target / Skill producer corpora

## Current OFFLINE diagnostics HTTP capture (2026-12-28)

`producer-offline-diagnostics.json` is byte-identical to the separately approved
`diag-tzKxlS2J/native/producer.json` (458686 bytes, schema 1).

- Bundle SHA-256: `68d85b1986f804a06ed8222ca4fbcf6c6d0cb0c922175d21be5efb110643cfdb`.
- Capture source digest: `8294848ec4bda59f60ec82bb7e7dc7097b0952fadc86497fa96293e6d726c37c`.
  All 487 pre/post snapshot entries agree. We checked the content and modes of
  all 132 producer inputs. Only `src/aiddos/runs/worker.py` and
  `src/aiddos/runs/worker_connection.py` changed since the D7 capture. The
  snapshots describe the time of capture, not later changes to Web consumers.
- One supervised batch, no retry. All 65 product HTTP bodies (Agent 20,
  Target 22, Skill 23) matched the retained bytes, including the three
  restart checks. Nine loopback synthetic provider requests, no real model.
  All handlers closed and the seven observed process identities retired.
- The bundle commits to the canonical private result without its trailing LF.
  The D7 bundle is retained and checked independently, never as a fallback.

## D7 HTTP capture (historical, 2026-12-27)

`producer-s02-d7.json` matches the supervised, operator-approved output
`d7-refresh-7GPVhJ7I/native/producer.json` byte for byte (455908 bytes).
The previous `producer-s02-offline.json` is retained and checked separately.

- Bundle SHA-256: `50894e4f54fe8bd8d9fc43a56365af7d844c6fcaa9b35238450e4afaba7782fe`.
- Capture source digest: `dd3012d31618717a8ec6214f93ed03dcd9fd5523e0ec356e99e05582f63f7b46`.
  All 479 before/after snapshot entries match. Both checkouts matched all
  132 producer hashes and modes. Only `src/aiddos/runs/lifetime.py` changed
  among producer inputs since the previous capture. The consumer-side
  packaging changes below are not backfilled into the snapshots.
- The script ran once without retries. Agent 20, Target 22 and Skill 23:
  all 65 product API response bodies matched the retained raw HTTP files.
  The loopback provider received three synthetic requests per variant, nine
  in total. There were no real-model calls. All three restarts were verified,
  all handlers closed and all seven observed process identities retired.
- The complete process receipts remain private. The public commitment hashes
  the canonical private result without the final LF. Replay neither contacts
  a provider nor grants permission for a future capture.

## Local HTTP capture before D7 (2026-12-27)

`producer-s02-offline.json` is the unchanged `producer.json` emitted by one
separately approved, supervised invocation of `tests/chat/chat_skill_capture.py`.
The provider was synthetic. The product API responses were not synthesized.

- Bundle SHA-256: `b661e1f1570e5e6c610374a7c6f28b8a530be0b3a08cb4e8c566474054ad7288`.
- Capture source digest: `644171f7b7af8a06920940b81bf403272b18754e0817968d77cdb7ffcff6c45d`.
  The 478-entry before/after snapshots match. The 132 producer inputs were
  checked against both the isolated checkout and the working copy, including
  file modes. The snapshots precede consumer packaging and are not rewritten.
- Agent 20, Target 22, Skill 23: 65 actual response bodies checked against the
  private HTTP files, including both sides of each restart. Three sequential
  variants, three synthetic requests each, no retries or real-model calls.
  All provider handlers closed. The supervisor and capture exited zero within
  900 seconds. The capture process and six API instances were verified gone.
- Private label `chat-current-JIEyOjpw` holds the complete process receipts,
  stdout, stores and private capture results. `capture.private_result_sha256`
  hashes the canonical `capture-result.json` object without its trailing LF.
  Only `actual_exit` and `cleanup_verified` from each process receipt are
  published. The HTTP strings are unchanged.

The new capture exposed a consumer bug: the tool transcript parser still
required Skill 1.0.0 on reads even though the current catalog returns 1.1.0.
The parser fix and regression tests followed capture. No producer input or
response body changed. Replay checks live producer content and modes even
for a single selected positive client case. Drift fails the test; no automatic
capture or fallback is allowed. This is not S02 acceptance, a real-model run
or an operating permit.

## Historical HTTPS-origin captures

`producer-https-origin.json` preserves the 2026-12-06 `chat-https-origin-v11`
capture, not the earlier v1 below. Its bundle SHA-256 is
`d072fa1e7eec805db2c196ea72ddcdecc228a3c82965db7d94aa72bd38e53a74`,
source digest `3c9f0e361c32d446544da7c36aa5e77f80dda78ea9e199e1153b12a6c3d64792`.
It recorded 409 source entries, 107 producer pins and 20/22/23 responses.

### Earlier HTTPS-origin receipt (2026-12-05, v1)

- Bundle SHA-256: `78d4d050b842267d1e5a441dfba3b8fbdd0bec09e68f08a6ab43b04b1e4b8251`.
- Capture source digest: `ec0f1b5a71d39983eeff46d9add6a2ff050ad9d3d5d699dc81033d3ea654fa5e`.
- Equal before/after source snapshots: 405 entries; 106 exact live producer hash/mode pins,
  including the current Guardian modules.
- Actual HTTP responses: Agent 20, Target 22, Skill 24, total 66. Every captured row is the
  actual HTTP body's exact bytes; counts reflect this execution, not copied historical counts.
- One all-variant batch, three synthetic provider requests per variant, nine total; no real
  model, DUT, PostgreSQL, browser or dependency download. Each variant used its own store and
  an API restart. This is not real-model or device acceptance.
- Capture exit 0, provider handlers closed (3/3 each), every observed process identity absent,
  deliberate SIGTERM shutdown with actual exit `-15`, cleanup verified.
- Raw responses, saved stores, synthetic requests, source snapshots and the capture receipt use
  private retained label `chat-https-origin-v1`.
- The change that required this recapture is the HTTPS development-origin acceptance in
  `src/aiddos/api/dev_access.py`; no chat runtime behavior changed.

The prior `producer-p0b1.json`, `producer-dev-lan.json` and every earlier bundle remain
unchanged and pinned as historical evidence. Their consumer-side entries are not rewritten,
and the live producer pins of the current bundle stay mandatory.

## Historical P0-B1 source refresh

The strict replay used `producer-p0b1.json`, emitted unchanged by a
separately user-approved invocation of `tests/chat/chat_skill_capture.py` on the
P0-B1 candidate. The prior `producer-dev-lan.json` remains unchanged and pinned
as historical evidence. All other preceding bundles below are also preserved.

- Bundle SHA-256: `17eec715a415f100c58f77ac53603809fcf66bcb778a546ced6df55f27acce33`.
- Capture source digest: `af3a8d8b6bee978be059df0c76b36e230f149973b38c5f714cda28cde435c232`.
- Equal before/after source snapshots: 399 entries; 104 exact live producer
  hash/mode pins, including the new local authority module.
- Actual HTTP responses: Agent 20, Target 22, Skill 23, total 65. Every captured
  row remains intact; counts reflect this execution rather than copied historical
  polling counts. Client request/approval/persistence/restart and negative
  assertions are retained.
- One all-variant batch, three synthetic provider requests per variant, nine
  total; no real model, DUT, PG, browser or dependency download. Each variant uses
  its own store and an API restart. This is not real-model or device acceptance.
- Capture and supervisor exit 0, completion within the original 900-second
  bound, provider handlers closed, all seven observed process identities absent
  (capture child plus six API instances). The existing outbound fixture guard
  permits only the invocation's loopback provider.
- Raw responses, saved stores, admission, source snapshots, supervisor and
  readback: `.hermes/artifacts/progress2-p0b1/attempt-5a1b1221c80b/chat-refresh/`.
  This refresh closes source evidence debt exposed by the changed `session.py`;
  it does not change chat runtime behavior. The original failed full Web run is
  retained at the task's `final-gates/web.log`.

Publication of this bundle, README and replay pins follows capture. Their
consumer-side snapshot entries are not rewritten; live producer pins stay
mandatory. No recapture or stale-source fallback happens during ordinary tests.

## Historical first native Skill closure

`producer.json` is the byte-identical package emitted by the admitted
`tests/chat/chat_skill_capture.py` renewal on the final candidate based on
`4412cc985dfa36c0419dbcdf008820753bdd1f97`, after correcting the tooling
PYTHONPATH test oracle. It is **actual loopback product API
output with a synthetic native provider**, not a real-model run, hand-authored
positive fixture, reconstructed response, browser proof or PostgreSQL proof.

- Bundle SHA-256: `cb3b7e080c6f59a5669429f9722a1ceddd057b949030971f0a8f2b933dda8732`.
- Capture source-manifest digest: `b7da80d6fd376bf7dc583a10ec7f18452cdc69e478dae6a67a5bb8c51d0ea3fb`.
- Positive HTTP rows: Agent 20, Target 22, Skill 23 (65 total). Every captured
  response and polling observation is retained; no row identity is duplicated.
  Compared with the preserved earlier 67-row bundle, Target completed with one
  fewer companion poll and one fewer turn poll; no response was discarded.
- Admission: one attempt for each variant; three synthetic provider requests
  each, nine total; real-model requests zero; automatic retries zero.
- Actual HTTP → native read/proposal → separate approval → persisted JSON and
  chat SQLite → API restart. The helper independently asserts the saved domain
  record, audit and revision, no preapproval mutation and no repeated provider
  dispatch after restart.
- The supervisor observed six owned API process identities (initial and restart
  for each variant) and verified their retirement. The three retained final API
  receipts record deliberate SIGTERM shutdown, actual exit `-15`. All provider
  handlers closed (3/3 each). Capture child and supervisor returned zero within
  the unchanged 900-second external supervision bound. Earlier capture receipts
  remain separate historical evidence, not rewritten results of this renewal.

### Gates at that historical checkpoint

`../chat-skill-producer-wire.test.ts` binds the entire bundle hash, equal original
source pre/post manifests, all 100 current backend/dependency/helper pins and
modes, all raw response hashes/lengths and all three authority variants. Exact
positive strings enter real `Response` objects and the shipped clients. All
captured runtime, session, grant/recovery, tool-turn, companion, decision and
turn-read rows are consumed. Target inventories, Skill summaries and both full
selected Skill reads are parsed through their shipped methods. In particular,
`toolClient.skill(requestedID)` validates the complete record and requested ID;
full record equality and revision floor are compared to the saved receipt.
Negative mutations are explicitly named **SYNTHETIC derivatives**, not captures.

The 366-entry source pre/post snapshots retain the exact producer-time bytes.
Subsequent bundle publication, replay-digest bindings and this README are
consumer-side packaging changes; their earlier entries in those snapshots are
not rewritten. The 100 current producer pins still include the corrected tooling
test. This bundle came from a new actual capture, not a hash-only refresh.

`../chat-target-producer-wire.test.ts` now checks the unchanged B1 corpus and
frozen `../chat-target-producer-data/producer-baseline.json` against all 92 actual
Git blobs/modes at base `5d41294644f1138f6638e69451e1e565a42c3b54`, tree
`ed72b8827aa7136c043cc8f12de417df6162bef8`. This establishes historical identity,
not current production. The old raw corpus, producer metadata and sidecar remain
byte-for-byte unchanged. That transition requires this exact new bundle and is
shipped atomically with the current strict replay test. There is no stale-pin
fallback, skip or automatic recapture.

### Replay command and historical retained evidence

Offline replay from `web/` (no server/browser/provider started):

```sh
node node_modules/vitest/vitest.mjs run \
  src/pages/ai/chat-skill-producer-wire.test.ts \
  src/pages/ai/chat-target-producer-wire.test.ts \
  src/pages/ai/chat-tool-producer-wire.test.ts \
  src/pages/ai/chat-tool-producer-client.test.ts \
  src/pages/ai/chat-tool-producer-hook.test.tsx \
  src/test/chat-grant-observer.test.ts
```

Use the campaign's sanitized, offline environment. Run the parent-owned canonical
gates separately. Raw HTTP files, persisted stores, synthetic requests,
source manifests, import origins, exclusive admission ledger, PID/start/boot and
provider/thread/socket cleanup observations, original freshness RED, command
receipts and JUnits are retained under the renewal evidence directory recorded
in `.hermes/artifacts/chat-agent/chat02b2-test-oracle-renewal-authorization.json`;
the actual capture is its `actual-capture/` subdirectory. The earlier
`.hermes/current-capture-delivery/` remains intact in the predecessor workspace.
Those retained local artifacts are not required to replay this committed bundle.
Creating a new capture requires a new explicit admission; running replay never
spends or renews that allowance.
