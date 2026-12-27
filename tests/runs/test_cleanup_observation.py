"""D7: observation is passive, bounded and local to one API operation."""

import asyncio
import time
from types import SimpleNamespace

import pytest

from aiddos.runs import lifetime
from aiddos.runs.lifetime import Manager


def test_observation_expires_before_close_without_releasing_or_cancelling():
    async def case():
        owner = Manager()
        release = asyncio.Event()
        handle = SimpleNamespace(closed=False)

        async def close():
            await release.wait()
            handle.closed = True

        async def work(op):
            handle.close = close
            op.connection = handle
            op.commit_issued = True
            return 202

        start = time.monotonic_ns()
        assert await owner.perform(time.monotonic() + 5, work) == 202
        received = time.monotonic_ns()
        (op,) = owner.operations
        try:
            assert op.cleanup_observation is None
            done, _ = await asyncio.wait({op.coordinator}, timeout=1.1)
            record = op.cleanup_observation
            assert record is not None, "no product observation while cleanup is held"
            assert start <= record.start_ns <= received < record.deadline_ns
            assert record.deadline_ns == record.start_ns + 1_000_000_000
            assert record.deadline_ns <= record.observed_ns <= time.monotonic_ns()
            assert record.outcome == "STILL_HELD"
            assert not done and not op.coordinator.cancelling() and not op.revoked
            assert op.cleanup_pending and not handle.closed and owner.operations == {op}
        finally:
            release.set()
            await op.coordinator
            await owner.shutdown()
        assert not owner.operations and op.settled() and handle.closed
        assert op.cleanup_observation is record and op.response.result() == (202, None)
        assert owner.drain_result["outcome"] == "CLEAN"

    asyncio.run(case())


@pytest.mark.parametrize("offset_ns", [-1, 0, 1])
def test_retirement_without_a_timer_turn_uses_the_original_cutoff(monkeypatch, offset_ns):
    # Advance only the observation clock. The event loop and API deadline stay real.
    now = 7_000_000_000
    clock = SimpleNamespace(monotonic=time.monotonic, monotonic_ns=lambda: now)
    monkeypatch.setattr(lifetime, "time", clock)

    async def case():
        owner = Manager()
        seen = []
        timers = []

        async def close():
            nonlocal now
            timers.append(seen[0]._cleanup_timer)
            now += 1_000_000_000 + offset_ns
            handle.closed = True

        handle = SimpleNamespace(closed=False, close=close)

        async def work(op):
            seen.append(op)
            op.connection = handle
            return 200

        assert await owner.perform(time.monotonic() + 5, work) == 200
        (op,) = seen
        assert op.coordinator.done() and op.settled() and not owner.operations
        record = op.cleanup_observation
        assert record.start_ns == 7_000_000_000 and record.deadline_ns == 8_000_000_000
        assert record.observed_ns == now and op._cleanup_timer is None
        (timer,) = timers
        assert timer.cancelled()
        assert record.outcome == ("RETIRED" if offset_ns < 0 else "STILL_HELD")
        await owner.shutdown()

    asyncio.run(case())


@pytest.mark.parametrize("connect", [True, False], ids=["connect", "driver"])
def test_pending_database_task_outlives_observation_until_single_close(connect):
    # Synthetic driver barriers; the API timeout, task cancellation and timer are real.
    async def case():
        owner = Manager()
        release = asyncio.Event()
        handle = SimpleNamespace(closed=False)
        cancellations, closes, seen = [], [], []

        async def close():
            closes.append(handle)
            handle.closed = True

        async def pending():
            try:
                await release.wait()
            except asyncio.CancelledError:
                cancellations.append(asyncio.current_task())
                await release.wait()
            return handle

        async def work(op):
            seen.append(op)
            if not connect:
                op.connection = handle
            await op.call(pending, connect=connect)

        handle.close = close
        try:
            with pytest.raises(lifetime.DraftError) as caught:
                await owner.perform(time.monotonic() + 0.25, work)
            assert caught.value.code == "RUN_DB_UNAVAILABLE"
            (op,) = seen
            task = op.connect_task if connect else op.driver_task
            await asyncio.wait_for(asyncio.shield(op.response), 2)
            done, _ = await asyncio.wait({op.coordinator}, timeout=1.1)
            record = op.cleanup_observation
            assert record.outcome == "STILL_HELD" and record.observed_ns >= record.deadline_ns
            assert not done and not op.coordinator.cancelling() and not task.done()
            assert task.cancelling() == int(not connect)
            assert cancellations == ([] if connect else [task])
            assert owner.operations == {op} and not closes and not handle.closed
        finally:
            release.set()
            await asyncio.gather(*(item.coordinator for item in seen))
            await owner.shutdown()
        assert task.result() is handle and op.connection is handle
        assert closes == [handle] and handle.closed and op.settled()
        assert not owner.operations and owner.drain_result["outcome"] == "CLEAN"
        assert op.cleanup_observation is record and list(owner.cleanup_observations) == [record]

    asyncio.run(case())


@pytest.mark.parametrize("closed", [True, False, None, "unreadable"])
def test_close_error_keeps_response_and_requires_confirmed_disposal(closed):
    class Handle:
        attempts = 0

        @property
        def closed(self):
            if closed == "unreadable":
                raise OSError("private state unavailable")
            return closed

        async def close(self):
            self.attempts += 1
            raise OSError("private close error")

    async def case():
        owner = Manager()
        seen = []
        handle = Handle()

        async def work(op):
            seen.append(op)
            op.connection = handle
            op.commit_issued = True
            return 202

        assert await owner.perform(time.monotonic() + 5, work) == 202
        (op,) = seen
        await op.coordinator
        record = op.cleanup_observation
        assert record.start_ns <= record.observed_ns < record.deadline_ns
        assert op.primary is None and op.disposal == ["CLOSE_ERROR"]
        if closed is True:
            assert record.outcome == "RETIRED" and not owner.operations
            await owner.shutdown()
        else:
            assert record.outcome == "UNCONFIRMED" and owner.operations == {op}
            with pytest.raises(RuntimeError, match="^S02_DRAIN_INCOMPLETE$"):
                await owner.shutdown()
            assert owner.drain_result["disposal_unconfirmed"] == 1
        assert handle.attempts == 1 and op.cleanup_observation is record

    asyncio.run(case())


def test_manager_keeps_only_bounded_observations_not_completed_operations():
    async def case():
        owner = Manager()
        seen = []

        async def work(op):
            seen.append(op)
            return 200

        for _ in range(6):
            assert await owner.perform(time.monotonic() + 5, work) == 200
        assert not owner.operations
        await owner.shutdown()
        records = list(owner.cleanup_observations)
        assert len(records) == 4
        for record, op in zip(records, seen[-4:], strict=True):
            assert record is op.cleanup_observation and record.outcome == "RETIRED"
            assert set(record.__slots__) == {"start_ns", "deadline_ns", "observed_ns", "outcome"}
            with pytest.raises(AttributeError):
                record.outcome = "overwritten"

    asyncio.run(case())


def test_early_timer_keeps_the_original_cutoff_through_rollback_and_close(monkeypatch):
    now = 0
    clock = SimpleNamespace(monotonic=time.monotonic, monotonic_ns=lambda: now)
    monkeypatch.setattr(lifetime, "time", clock)

    async def case():
        owner = Manager()
        observed = []
        loop = asyncio.get_running_loop()
        schedule = loop.call_later

        def early(delay, callback, *args, **kwargs):
            if getattr(callback, "__self__", None) is op:
                observed.append(delay)
                return schedule(0, callback, *args, **kwargs)
            return schedule(delay, callback, *args, **kwargs)

        async def rollback(*args):
            nonlocal now
            now = 750_000_000
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert op.cleanup_observation is None

        async def close():
            nonlocal now
            now = 1_000_000_000
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert op in owner.operations and op.cleanup_pending
            assert op.cleanup_observation.outcome == "STILL_HELD"
            op.connection.closed = True

        async def work(operation):
            nonlocal op
            op = operation
            op.transaction = SimpleNamespace(__aexit__=rollback)
            op.connection = SimpleNamespace(closed=False, close=close)
            monkeypatch.setattr(loop, "call_later", early)
            return 200

        op = None
        assert await owner.perform(time.monotonic() + 5, work) == 200
        await op.coordinator
        assert observed == [1.0, 0.25]
        assert op.cleanup_observation.deadline_ns == op.cleanup_observation.observed_ns == now
        assert not op.disposal and not owner.operations and len(owner.cleanup_observations) == 1
        await owner.shutdown()

    asyncio.run(case())
