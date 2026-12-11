"""Public exact-Run recovery entry point delegating to aiddos.runs."""

from aiddos.runs.reconcile import main, run

__all__ = ["run", "main"]


if __name__ == "__main__":
    raise SystemExit(main())
