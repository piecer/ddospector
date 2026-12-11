"""Explicit local Guardian supervisor entry point; never automatic activation."""

from aiddos.lab.supervisor import main, run

__all__ = ["run", "main"]


if __name__ == "__main__":
    raise SystemExit(main())