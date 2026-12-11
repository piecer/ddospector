"""Public baseline executor entry point; delegated execution stays BASELINE_ONLY."""

from aiddos.lab.baseline import BaselineError, execute, tls_context

__all__ = ["execute", "tls_context", "BaselineError"]
