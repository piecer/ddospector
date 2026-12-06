# Security policy

## Reporting

Report a vulnerability through this repository's Security tab (private vulnerability
reporting). Do not open a public issue, discussion or pull request for an unfixed
vulnerability, and do not include secrets, environment values or credential file contents
in the report.

This is a single-maintainer project, so response times are not guaranteed. A report is
read, reproduced against the documented boundaries below, and answered with what is
actually verified rather than with a promise.

## What counts as a boundary violation

The project's safety boundaries are contractual, not cosmetic. A report is in scope when
behavior contradicts the documented contract, for example:

- an endpoint documented as denied is reachable, or a denial is evaluated after the body
  grammar instead of before it,
- a credential reference value is stored, returned, logged, reflected, or resolved outside
  the single owned request that needs it,
- inference, provider activation, LIVE traffic, device control or defense verdicts are
  claimed or performed without an explicit operator authority,
- the outbound AI probe is active without the exact `DDOSPECTOR_AI_OUTBOUND=1` authority,
  or the probe does more than one bounded request (no proxy, no redirect, no retry,
  65536-byte response cap, connect 3s / write 5s / read 10s),
- Origin, host, strict-JSON, body-size, loopback or process-custody checks are bypassed,
- a child process or resource is left without proof of owned cleanup.

Configuration that a documented authority explicitly admits (for example the operator setting
the outbound flag) is not a vulnerability by itself; bypassing or silently widening that
authority is.

## Out of scope

- The operator's own machine, reverse proxy, TLS termination, network restriction and any
  credential they place in their environment.
- Reports against a fork, a modified checkout, or a tree whose producer-pinned evidence no
  longer matches its own capture.
- Dependency advisories already tracked upstream, unless this repository can actually reach
  the affected path.

## Do not

Do not run the project against third-party targets, generate LIVE traffic, or point it at
infrastructure you do not own. The project refuses that by default, and an accepted report
must not require doing it to reproduce.
