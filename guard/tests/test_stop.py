from __future__ import annotations

import asyncio
import threading
import time

import pytest

from switchyard_guard import Entry, Guard, Policy, Stopped, checkpoint, commit, fingerprint


def ends(guard: Guard) -> list[Entry]:
    return [entry for entry in guard.ledger.entries() if entry.event == "end"]


def make_guard() -> Guard:
    return Guard(Policy({"job.run": "write", "net.read": "read"}))


def test_calls_while_latched_never_run_and_reset_reopens() -> None:
    guard = make_guard()
    ran = []

    @guard.gated("job.run", "write")
    def job() -> str:
        ran.append(1)
        return "done"

    guard.stop("maintenance")
    assert (guard.state.latched, guard.state.reason, guard.state.generation) == (True, "maintenance", 1)
    with pytest.raises(Stopped) as stopped:
        job()
    assert ran == []
    assert (stopped.value.receipt.event, stopped.value.receipt.code) == ("refuse", "denied.stop-active")

    guard.reset()
    assert job() == "done"
    assert guard.state.generation == 2
    assert [entry.event for entry in guard.ledger.entries()] == ["open", "stop", "refuse", "reset", "clear", "end"]


def test_a_checkpointing_tool_ends_at_the_next_checkpoint_after_stop() -> None:
    guard = make_guard()
    done = []

    @guard.gated("job.run", "write")
    def migrate(rows: int) -> int:
        for row in range(rows):
            checkpoint()
            time.sleep(0.001)
            done.append(row)
        return len(done)

    threading.Timer(0.05, guard.stop).start()
    with pytest.raises(Stopped) as stopped:
        migrate(5_000)
    assert 0 < len(done) < 5_000
    receipt = stopped.value.receipt
    assert (receipt.event, receipt.code, receipt.result) == ("end", "stopped.in-flight", None)


def test_a_tool_cannot_swallow_a_stop_with_except_exception() -> None:
    guard = make_guard()

    @guard.gated("job.run", "write")
    def careless() -> str:
        try:
            guard.stop()
            checkpoint()
        except Exception:
            return "kept going"
        return "kept going"

    with pytest.raises(Stopped) as stopped:
        careless()
    assert stopped.value.receipt.code == "stopped.in-flight"


def test_a_result_finished_after_a_stop_is_withheld() -> None:
    guard = make_guard()

    @guard.gated("job.run", "write")
    def ignores_checkpoints() -> str:
        guard.stop()
        return "secret result"

    with pytest.raises(Stopped) as stopped:
        ignores_checkpoints()
    receipt = stopped.value.receipt
    assert (receipt.code, receipt.result) == ("stopped.after-return", None)


def test_a_token_issued_before_stop_stays_invalid_after_reset() -> None:
    guard = make_guard()
    entered, release = threading.Event(), threading.Event()
    outcome: list[object] = []

    @guard.gated("job.run", "write")
    def slow() -> str:
        entered.set()
        release.wait(5)
        return "late"

    def worker() -> None:
        try:
            outcome.append(slow())
        except Stopped as stopped:
            outcome.append(stopped.receipt.code)

    thread = threading.Thread(target=worker)
    thread.start()
    assert entered.wait(5)
    guard.stop()
    guard.reset()  # The gate is open again, but not for the call admitted before the stop.
    release.set()
    thread.join(5)
    assert outcome == ["stopped.after-return"]
    release.clear()
    threading.Timer(0.01, release.set).start()
    assert slow() == "late"


def test_checkpoint_outside_a_gated_call_does_nothing() -> None:
    checkpoint()


async def _silent_server() -> tuple[asyncio.Server, int]:
    """A real TCP server that accepts and never answers, like a hung upstream."""

    async def hold(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.read()
        writer.close()

    server = await asyncio.start_server(hold, "127.0.0.1", 0)
    return server, server.sockets[0].getsockname()[1]


def _gated_reader(guard: Guard):  # type: ignore[no-untyped-def]
    @guard.gated("net.read", "read")
    async def fetch(port: int) -> bytes:
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        try:
            writer.write(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            await writer.drain()
            return await reader.read(1)
        finally:
            writer.close()

    return fetch


def test_stop_cancels_an_async_call_blocked_on_a_socket() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)
        server, port = await _silent_server()
        async with server:
            asyncio.get_running_loop().call_later(0.05, guard.stop)
            started = time.monotonic()
            with pytest.raises(Stopped) as stopped:
                async with asyncio.timeout(2):  # Fail rather than hang if the stop never lands.
                    await fetch(port)
            assert time.monotonic() - started < 1
            assert stopped.value.receipt.code == "stopped.in-flight"
            # The cancel was absorbed: the caller's task is not left half-cancelled.
            assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]
            await asyncio.sleep(0.01)

    asyncio.run(scenario())


def test_stop_from_another_thread_reaches_an_async_call() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)
        server, port = await _silent_server()
        async with server:
            threading.Timer(0.05, guard.stop).start()
            with pytest.raises(Stopped) as stopped:
                async with asyncio.timeout(2):  # Fail rather than hang if the stop never lands.
                    await fetch(port)
            assert stopped.value.receipt.code == "stopped.in-flight"

    asyncio.run(scenario())


def test_a_cancel_that_is_not_a_stop_is_recorded_and_propagates() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)
        server, port = await _silent_server()
        async with server:
            task = asyncio.create_task(fetch(port))
            await asyncio.sleep(0.05)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        [receipt] = ends(guard)
        assert receipt.code == "failed.cancelled"
        assert not guard.state.latched

    asyncio.run(scenario())


def test_nested_async_calls_each_get_a_stopped_receipt() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)

        @guard.gated("job.run", "write")
        async def crawl(port: int) -> bytes:
            return await fetch(port)

        server, port = await _silent_server()
        async with server:
            asyncio.get_running_loop().call_later(0.05, guard.stop)
            with pytest.raises(Stopped):
                async with asyncio.timeout(2):
                    await crawl(port)
            assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]
        assert [(e.tool, e.code) for e in ends(guard)] == [("fetch", "stopped.in-flight"), ("crawl", "stopped.in-flight")]

    asyncio.run(scenario())


def test_async_calls_that_finish_are_released() -> None:
    async def scenario() -> None:
        guard = make_guard()

        @guard.gated("net.read", "read")
        async def answer(question: str) -> int:
            await asyncio.sleep(0)
            return 42

        assert await answer("life") == 42
        [receipt] = ends(guard)
        assert (receipt.code, receipt.result) == ("completed", fingerprint(42))

    asyncio.run(scenario())


def test_a_timeout_around_a_gated_call_stays_a_timeout() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)
        server, port = await _silent_server()
        async with server:
            with pytest.raises(TimeoutError):
                async with asyncio.timeout(0.05):
                    await fetch(port)
        [receipt] = ends(guard)
        assert receipt.code == "failed.cancelled"

    asyncio.run(scenario())


def test_pressing_stop_twice_cancels_once() -> None:
    async def scenario() -> None:
        guard = make_guard()
        fetch = _gated_reader(guard)
        server, port = await _silent_server()
        async with server:
            loop = asyncio.get_running_loop()
            loop.call_later(0.05, guard.stop)
            loop.call_later(0.05, guard.stop)
            with pytest.raises(Stopped):
                async with asyncio.timeout(2):
                    await fetch(port)
            assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]

    asyncio.run(scenario())


def test_a_tool_that_swallows_the_cancel_still_has_its_result_withheld() -> None:
    async def scenario() -> None:
        guard = make_guard()

        @guard.gated("job.run", "write")
        async def stubborn() -> str:
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                pass
            return "finished anyway"

        asyncio.get_running_loop().call_later(0.05, guard.stop)
        with pytest.raises(Stopped) as stopped:
            async with asyncio.timeout(2):
                await stubborn()
        assert stopped.value.receipt.code == "stopped.after-return"
        assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]

    asyncio.run(scenario())


def test_revoking_one_call_leaves_the_others_running() -> None:
    async def scenario() -> None:
        guard = make_guard()
        finish = asyncio.Event()

        @guard.gated("job.run", "write")
        async def job(number: int) -> int:
            await finish.wait()
            return number

        tasks = [asyncio.create_task(job(number)) for number in range(3)]
        await asyncio.sleep(0.01)
        guard.revoke(call=guard.state.running[1].call)
        with pytest.raises(Stopped) as stopped:
            await tasks[1]
        assert stopped.value.receipt.code == "stopped.in-flight"
        finish.set()
        assert await asyncio.gather(tasks[0], tasks[2]) == [0, 2]
        assert not guard.state.latched

    asyncio.run(scenario())


def test_revoking_an_outer_call_reaches_the_call_inside_it() -> None:
    async def scenario() -> None:
        guard = make_guard()

        @guard.gated("net.read")
        async def fetch() -> None:
            await asyncio.sleep(3600)

        @guard.gated("job.run", "write")
        async def crawl() -> None:
            await fetch()

        asyncio.get_running_loop().call_later(0.02, lambda: guard.revoke(capability="job.run"))
        with pytest.raises(Stopped):
            async with asyncio.timeout(2):
                await crawl()
        assert [(e.tool, e.code) for e in ends(guard)] == [("fetch", "stopped.in-flight"), ("crawl", "stopped.in-flight")]
        assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]

    asyncio.run(scenario())


def test_revoking_only_the_inner_call_ends_the_outer_one_as_nested() -> None:
    async def scenario() -> None:
        guard = make_guard()

        @guard.gated("net.read")
        async def fetch() -> None:
            await asyncio.sleep(3600)

        @guard.gated("job.run", "write")
        async def crawl() -> None:
            await fetch()

        asyncio.get_running_loop().call_later(0.02, lambda: guard.revoke(capability="net.read"))
        with pytest.raises(Stopped):
            async with asyncio.timeout(2):
                await crawl()
        assert [(e.tool, e.code) for e in ends(guard)] == [("fetch", "stopped.in-flight"), ("crawl", "stopped.nested")]
        assert asyncio.current_task().cancelling() == 0  # type: ignore[union-attr]

    asyncio.run(scenario())


def test_stop_does_not_return_while_a_commit_is_in_progress() -> None:
    guard = make_guard()
    inside, log = threading.Event(), []

    @guard.gated("job.run", "write")
    def job() -> None:
        with commit():
            inside.set()
            time.sleep(0.05)
            log.append("committed")

    def target() -> None:
        with pytest.raises(Stopped):
            job()

    thread = threading.Thread(target=target)
    thread.start()
    inside.wait(5)
    guard.stop()
    log.append("stop returned")
    thread.join(5)
    assert log == ["committed", "stop returned"]


def test_two_calls_that_each_stop_from_inside_a_commit_do_not_deadlock() -> None:
    guard = make_guard()
    both = threading.Barrier(2)

    @guard.gated("job.run", "write")
    def job() -> None:
        with commit():
            both.wait(5)
            guard.stop()

    def target() -> None:
        with pytest.raises(Stopped):
            job()

    threads = [threading.Thread(target=target, daemon=True) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
        assert not thread.is_alive()
