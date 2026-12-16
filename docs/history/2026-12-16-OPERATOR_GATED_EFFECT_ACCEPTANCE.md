# Operator-gated effect acceptance — 2026-12-16

This is a dated operational observation, not source-bound release acceptance and
not a standing authorization. The retained receipt does not contain a Git tree,
deployed package or served-asset binding.

## Approved scope

- LIVE: one baseline request followed by two sequential TEST_LOAD requests to an
  operator-owned loopback HTTP service.
- LIVE limits: 1,000 ms interval, concurrency 1, retry 0, total request budget 3.
- MCP: `initialize`, `notifications/initialized`, `tools/list`, then one
  separately confirmed `read_counter({})` call to a loopback streamable-HTTP
  server.
- AI inference was not included.

## Observed result

- The LIVE peer observed exactly three requests: one baseline and two TEST_LOAD.
- The LIVE session completed all three admitted attempts and produced
  `SERVICE_PROBE_SATISFIED` under `DETERMINISTIC_RULE_ENGINE` authority.
- Reuse of the consumed LIVE confirmation token was rejected with
  `OPERATOR_CONFIRMATION_INVALID` before another peer request.
- The API reported four MCP protocol requests, and the retained peer tool log
  records exactly one `read_counter` effect. The returned value was `counter=0`
  and the API reported `ACTUAL_SERVER_RESPONSE` with
  `OPERATOR_CONFIRMED_TOOL_CALL` authority.
- Reuse of the consumed MCP confirmation token was rejected with
  `OPERATOR_CONFIRMATION_INVALID` before another peer request.


## Retained receipt

The private retained evidence label is `effect-e2e-20261216`. Its portable
summary file has SHA-256:

`6a61e59ba70e001bea10ed45c1ac54ed7d3d3d977e75be714614adc43ddf333e`

The retained receipt contains no confirmation token or credential value. Its
summary digest binds the summarized outcomes, not the source revision or every
supporting runtime observation. This record does not authorize repeating either
effect.
