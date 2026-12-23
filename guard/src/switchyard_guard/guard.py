"""The signal box around real functions: threads, tasks, clocks and the ledger.

Every decision is made by interlocking.py under one lock, and the ledger line is written under
the same lock, so the order in the ledger is the order things were decided in.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, ParamSpec, TypeVar

from .fingerprint import fingerprint
from .interlocking import Check, Decision, Interlocking, Running
from .ledger import GENESIS, Entry, Event, Ledger, MemoryLedger
from .policy import Call, Policy, Risk
from .verify import check_chain

P = ParamSpec("P")
R = TypeVar("R")

_CANCEL = "switchyard_guard.stop"


class Stopped(BaseException):
    """This call has lost its authority, or everything is stopped. A BaseException, like
    KeyboardInterrupt, so a tool's or agent loop's `except Exception` can't swallow it."""

    def __init__(self, receipt: Entry | None = None) -> None:
        super().__init__(f"{receipt.tool} stopped: {receipt.code}" if receipt else "stopped")
        self.receipt = receipt


class Denied(Exception):
    """The call was refused before it ran. Agent loops can hand this back to the model."""

    def __init__(self, receipt: Entry, decision: Decision) -> None:
        super().__init__(f"{receipt.tool} denied: {decision.code}")
        self.receipt = receipt
        self.decision = decision


class BudgetExhausted(Denied):
    """A budget has no room for this call. `decision.retry_after_ms` says when it will, if ever."""


class Held(Denied):
    """The call may clear later: people have to approve it, or a conflicting call has to end.
    Make the same call again, or gate the tool with `wait=` to stand at the signal."""

    @property
    def ticket(self) -> str | None:
        return self.decision.ticket


class LedgerBroken(RuntimeError):
    """The ledger given to a guard doesn't verify, so what it says about budgets can't be used."""


@dataclass(frozen=True)
class GuardState:
    latched: bool
    reason: str | None
    generation: int
    running: tuple[Running, ...]


@dataclass(eq=False)
class Admission:
    """One call that has been let in. `finish` must be called exactly once, when the work has
    really ended, because that is what unlocks its route."""

    guard: Guard
    call: Call
    run: Running
    args_fingerprint: str
    parent: Admission | None
    task: asyncio.Task[Any] | None = None
    commits: threading.RLock = field(default_factory=threading.RLock)

    @property
    def halted(self) -> bool:
        """Has this call, or a gated call it runs inside, lost its authority?"""
        return self.run.revoked is not None or (self.parent is not None and self.parent.halted)

    def finish(self, code: str = "completed", result: Any = None) -> Entry:
        done = fingerprint(result, self.guard._key) if code == "completed" else None
        return self.guard._finish(self, code, done)


_active: contextvars.ContextVar[Admission | None] = contextvars.ContextVar("switchyard_guard_active", default=None)
_agent: contextvars.ContextVar[str] = contextvars.ContextVar("switchyard_guard_agent", default="main")
_committing = threading.local()


def checkpoint() -> None:
    """Raise Stopped if the gated call this code runs inside has been stopped or revoked.

    Call it between units of work in a long-running tool. Outside a gated call it does nothing.
    """
    active = _active.get()
    if active is not None and active.halted:
        raise Stopped()


@contextmanager
def commit() -> Iterator[None]:
    """Wrap one side effect of a gated call. It runs whole or not at all, and `stop()` does not
    return while one is running. Keep it short, and don't await inside it."""
    active = _active.get()
    if active is None:
        yield
        return
    with active.commits:
        if active.halted:
            raise Stopped()
        _committing.depth = getattr(_committing, "depth", 0) + 1
        try:
            yield
        finally:
            _committing.depth -= 1


class Guard:
    """Checks every gated call against a policy, keeps conflicting calls apart, takes authority
    back from running calls, and writes a chained ledger entry for each decision.

    Given a ledger that already has entries, it carries on from them: spent budgets stay spent
    and a stop stays latched across a restart.
    """

    def __init__(
        self,
        policy: Policy,
        ledger: Ledger | None = None,
        *,
        fingerprint_key: bytes | None = None,
        clock: Callable[[], int] | None = None,
    ) -> None:
        self.policy = policy
        self.ledger: Ledger = ledger if ledger is not None else MemoryLedger()
        self._key = fingerprint_key
        self._clock = clock or _steady_clock()
        self._core = Interlocking(policy)
        self._lock = threading.RLock()
        self._changed = threading.Condition(self._lock)
        self._waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()
        self._admitted: dict[int, Admission] = {}
        self._cancelled: set[asyncio.Task[Any]] = set()
        self._seq, self._head = 0, GENESIS
        self._open()

    # What an operator does

    @property
    def state(self) -> GuardState:
        with self._lock:
            core = self._core
            return GuardState(core.latched, core.reason, core.generation, tuple(core.running.values()))

    @property
    def head(self) -> str:
        """The hash of the last ledger entry. Keep it somewhere else and `switchyard verify
        --head` can tell if entries were later cut off the end."""
        with self._lock:
            return self._head

    def spent(self, budget: str) -> tuple[int, int]:
        """Calls and cost currently counted against a budget."""
        with self._lock:
            self._core.tick(self._clock())
            return self._core.spent(budget)

    def stop(self, reason: str = "operator-stop") -> Entry:
        """Stop everything. Nothing new starts, and running calls end at their next checkpoint,
        or at their current await if they are async. Once this returns, no commit is in progress
        and none will begin. Pressing it again changes nothing."""
        with self._lock:
            latched = self._core.stop(reason)
            try:
                entry = self._write("stop", reason if latched else "already-stopped")
            finally:
                self._notify()
        self._reach_halted()
        return entry

    def reset(self) -> Entry:
        """Open the gate to new calls. Calls stopped before this never get their authority back."""
        with self._lock:
            opened = self._core.reset()
            entry = self._write("reset", "operator-reset" if opened else "already-open")
            self._notify()
        return entry

    def revoke(self, *, capability: str | None = None, agent: str | None = None, call: int | None = None) -> Entry:
        """Take back one capability, one agent or one call, reaching calls already running.
        A capability or agent stays closed until `restore`."""
        self._one_of(capability, agent, call)
        with self._lock:
            self._core.revoke(capability=capability, agent=agent, call=call)
            entry = self._write("revoke", "operator-revoke", capability=capability, agent=agent, call=call)
            self._notify()
        self._reach_halted()
        return entry

    def restore(self, *, capability: str | None = None, agent: str | None = None) -> Entry:
        self._one_of(capability, agent)
        with self._lock:
            self._core.restore(capability=capability, agent=agent)
            entry = self._write("restore", "operator-restore", capability=capability, agent=agent)
            self._notify()
        return entry

    def approve(self, ticket: str, person: str) -> Entry:
        """Record one person's approval of one held call. The entry's code is `approved` or why
        it didn't count. The guard believes `person`, so authenticate them before you call this."""
        with self._lock:
            waiting = self._core.tickets.get(ticket)
            code = self._core.approve(ticket, person, self._clock())
            entry = self._write(
                "approve", code, agent=person, ticket=ticket,
                capability=waiting.capability if waiting else None, args=waiting.args_fingerprint if waiting else None,
            )
            self._notify()
        return entry

    def waiting(self) -> list[tuple[str, str, str, list[str]]]:
        """Calls held for approval, as (ticket, agent, tool, who has approved so far)."""
        with self._lock:
            self._core.tick(self._clock())
            return [(t.ticket, t.agent, t.tool, self._core.approvals(t.ticket)) for t in self._core.tickets.values()]

    # What a tool goes through

    @contextmanager
    def agent(self, name: str) -> Iterator[None]:
        """Gated calls made inside this block are made by `name`."""
        token = _agent.set(name)
        try:
            yield
        finally:
            _agent.reset(token)

    def admit(self, tool: str, capability: str, risk: Risk | str, args: Mapping[str, Any], *,
              agent: str | None = None, wait: float = 0.0) -> Admission:
        """Let one call in, or raise Denied, Held or Stopped. For code that can't use `gated`,
        such as a proxy: call `finish()` on what this returns when the work has really ended."""
        request = self._prepare(tool, capability, Risk.parse(risk), args, agent)
        deadline = time.monotonic() + wait
        logged: str | None = None
        with self._changed:
            while True:
                got = self._try(*request, logged, None)
                if isinstance(got, Admission):
                    return got
                logged = got[0].code
                left = deadline - time.monotonic()
                if got[0].outcome == "refuse" or left <= 0:
                    raise _refusal(*got)
                self._changed.wait(left)

    async def admit_async(self, tool: str, capability: str, risk: Risk | str, args: Mapping[str, Any], *,
                          agent: str | None = None, wait: float = 0.0) -> Admission:
        """Like `admit`, without blocking the event loop. A stop cancels the current task."""
        request = self._prepare(tool, capability, Risk.parse(risk), args, agent)
        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        deadline = loop.time() + wait
        logged: str | None = None
        while True:
            waiter = (loop, asyncio.Event())
            with self._lock:
                got = self._try(*request, logged, task)
                if isinstance(got, Admission):
                    return got
                left = deadline - loop.time()
                if got[0].outcome == "refuse" or left <= 0:
                    raise _refusal(*got)
                logged = got[0].code
                self._waiters.add(waiter)  # Under the lock, so a change can't slip past unseen.
            try:
                with suppress(TimeoutError):
                    async with asyncio.timeout(left):
                        await waiter[1].wait()
            finally:
                self._waiters.discard(waiter)

    def gated(
        self, capability: str, risk: Risk | str = Risk.READ, *, name: str | None = None, wait: float = 0.0
    ) -> Callable[[Callable[P, R]], Callable[P, R]]:
        """Gate a function. `wait` is how many seconds a held call may stand at the signal before
        `Held` is raised; by default it doesn't wait."""
        tier = Risk.parse(risk)

        def decorate(func: Callable[P, R]) -> Callable[P, R]:
            signature = inspect.signature(func)
            tool = name or func.__qualname__.rpartition("<locals>.")[2]

            def bind(args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
                bound = signature.bind(*args, **kwargs)
                bound.apply_defaults()
                return dict(bound.arguments)

            if inspect.iscoroutinefunction(func):

                @functools.wraps(func)
                async def run_async(*args: P.args, **kwargs: P.kwargs) -> Any:
                    admission = await self.admit_async(tool, capability, tier, bind(args, kwargs), wait=wait)
                    context = _active.set(admission)
                    try:
                        result = await func(*args, **kwargs)
                    except asyncio.CancelledError as cancel:
                        if cancel.args == (_CANCEL,) and admission.halted:
                            raise Stopped(admission.finish("stopped.in-flight")) from None
                        # Someone else's cancel (a timeout, a task group) keeps its meaning.
                        admission.finish("failed.cancelled")
                        raise
                    except Stopped:
                        raise _passed_up(admission) from None
                    except BaseException:
                        admission.finish("failed.exception")
                        raise
                    finally:
                        _active.reset(context)
                    return _release(admission, result)

                return run_async  # type: ignore[return-value]

            @functools.wraps(func)
            def run(*args: P.args, **kwargs: P.kwargs) -> R:
                admission = self.admit(tool, capability, tier, bind(args, kwargs), wait=wait)
                context = _active.set(admission)
                try:
                    result = func(*args, **kwargs)
                except Stopped:
                    raise _passed_up(admission) from None
                except BaseException:
                    admission.finish("failed.exception")
                    raise
                finally:
                    _active.reset(context)
                return _release(admission, result)

            return run

        return decorate

    # Under the lock

    def _prepare(self, tool: str, capability: str, risk: Risk, args: Mapping[str, Any],
                 agent: str | None) -> tuple[Call, str, tuple[Check, ...]]:
        checkpoint()  # A tool that has been stopped can't start another one.
        call = Call(tool, capability, risk, MappingProxyType(dict(args)), agent or _agent.get())
        rules = tuple(Check(f"rule.{r.name}", r.passes(call)) for r in self.policy.rules if r.applies_to(call))
        return call, fingerprint(dict(args), self._key), rules

    def _try(self, call: Call, args: str, rules: tuple[Check, ...], logged: str | None,
             task: asyncio.Task[Any] | None) -> Admission | tuple[Decision, Entry]:
        """One attempt at the gate. A held call that tries again is only written down when the
        reason changes. Call with the lock held."""
        decision = self._core.request(call, self._clock(), args, rules)
        about: dict[str, Any] = {"agent": call.agent, "tool": call.tool, "capability": call.capability,
                 "risk": call.risk.label, "args": args, "ticket": decision.ticket}
        if decision.call is not None:
            run = self._core.running[decision.call]
            try:
                self._write("clear", decision.code, call=decision.call, cost=decision.cost, **about)
            except BaseException:
                self._core.release(decision.call)  # It never started.
                raise
            admission = Admission(self, call, run, args, _active.get(), task)
            self._admitted[run.call] = admission
            return admission
        if decision.code == logged:
            return decision, Entry(-1, self._core.now, "hold", decision.code, self._core.generation, **about)
        return decision, self._write("hold" if decision.outcome == "hold" else "refuse", decision.code, **about)

    def _finish(self, admission: Admission, code: str, result: str | None) -> Entry:
        with self._lock:
            run = admission.run
            if self._admitted.pop(run.call, None) is None:
                raise RuntimeError(f"call {run.call} has already ended")
            if code == "completed" and admission.halted:
                code, result = "stopped.after-return", None  # Too late: the result is withheld.
            self._core.release(run.call)
            try:
                return self._write(
                    "end", code, call=run.call, agent=run.agent, tool=admission.call.tool, capability=run.capability,
                    result=result,
                )
            finally:
                self._notify()
                self._settle(admission)

    def _write(self, event: Event, code: str, **fields: Any) -> Entry:
        entry = Entry(self._seq, self._core.tick(self._clock()), event, code, self._core.generation, self._head,
                      **fields).sealed(self._key)
        try:
            self.ledger.append(entry)
        except BaseException:
            # Losing the record fails safe: everything stops until someone looks and resets.
            self._core.stop("ledger-write-failed")
            self._notify()
            for admission in self._admitted.values():
                self._cancel(admission)
            raise
        self._seq, self._head = entry.seq + 1, entry.hash
        return entry

    def _open(self) -> None:
        """Start a ledger, or carry on from the one given."""
        entries = self.ledger.entries()
        if entries:
            if broken := check_chain(entries, self._key):
                raise LedgerBroken(f"entry {broken.seq} {broken.detail}, so this ledger can't be continued")
            self._core.tick(entries[-1].at_ms)
            self._seq, self._head = entries[-1].seq + 1, entries[-1].hash
            stopped: str | None = None
            closed: set[tuple[str, str]] = set()
            running: dict[int, Entry] = {}
            ran: dict[str, set[str]] = {}
            for entry in entries:
                if entry.event == "stop":
                    stopped = stopped or entry.code
                elif entry.event == "reset":
                    stopped = None
                elif entry.event in ("revoke", "restore") and entry.call is None:
                    key = ("capability", entry.capability) if entry.capability else ("agent", entry.agent or "")
                    (closed.add if entry.event == "revoke" else closed.discard)(key)
                    if entry.event == "restore" and entry.agent:
                        ran.pop(entry.agent, None)
                elif entry.event == "clear":
                    running[entry.call or 0] = entry
                    ran.setdefault(entry.agent or "", set()).add(entry.capability or "")
                elif entry.event == "end":
                    running.pop(entry.call or 0, None)
            self._core.resume(
                spends=[(e.at_ms, e.capability or "", e.cost or 0) for e in entries if e.event == "clear"],
                latched=stopped,
                generation=entries[-1].generation,
                closed_capabilities=[value for kind, value in closed if kind == "capability"],
                closed_agents=[value for kind, value in closed if kind == "agent"],
                ran=ran,
                last_call=max((e.call or 0 for e in entries), default=0),
                last_ticket=max((int(e.ticket[1:]) for e in entries if e.event != "approve" and e.ticket), default=0),
            )
            for call, entry in running.items():  # The process they ran in is gone.
                self._write("end", "lost.restart", call=call, agent=entry.agent, tool=entry.tool, capability=entry.capability)
        self._write("open", "opened", policy=self.policy.fingerprint)

    # Reaching running calls

    def _notify(self) -> None:
        self._changed.notify_all()
        for loop, event in list(self._waiters):
            with suppress(RuntimeError):  # The waiter's loop has closed.
                loop.call_soon_threadsafe(event.set)

    def _reach_halted(self) -> None:
        with self._lock:
            halted = [admission for admission in self._admitted.values() if admission.halted]
        for admission in halted:
            self._cancel(admission)
        if getattr(_committing, "depth", 0):
            return  # Pressed from inside a commit. Waiting for another one doing the same would deadlock.
        for admission in halted:
            with admission.commits:
                pass  # Whoever held this was mid-commit. The next one to try sees it is halted.

    def _cancel(self, admission: Admission) -> None:
        if admission.task is not None:
            with suppress(RuntimeError):
                admission.task.get_loop().call_soon_threadsafe(self._cancel_if_running, admission.task)

    def _cancel_if_running(self, task: asyncio.Task[Any]) -> None:
        # Runs on the task's own loop, so the call can't end between this check and the cancel.
        # A later call on the same task, let in after a reset, is left alone.
        with self._lock:
            if task in self._cancelled or not any(a.task is task and a.halted for a in self._admitted.values()):
                return
            self._cancelled.add(task)  # One cancel per task, however often stop() is pressed.
        task.cancel(_CANCEL)

    def _settle(self, admission: Admission) -> None:
        task = admission.task
        if task is not None and task in self._cancelled and not any(a.task is task and a.halted for a in self._admitted.values()):
            # Undo our own cancel, delivered or swallowed by the tool, so the caller's task isn't
            # left half-cancelled for a later timeout or task group to trip over.
            self._cancelled.discard(task)
            task.uncancel()

    def _one_of(self, capability: str | None, agent: str | None, call: int | None = None) -> None:
        if sum(value is not None for value in (capability, agent, call)) != 1:
            raise ValueError("name exactly one capability, agent or call")
        if capability is not None and capability not in self.policy.capabilities:
            raise ValueError(f"{capability} is not a capability in this policy")


def _release(admission: Admission, result: R) -> R:
    entry = admission.finish("completed", result)
    if entry.code != "completed":
        raise Stopped(entry)
    return result


def _passed_up(admission: Admission) -> Stopped:
    """The tool raised Stopped, for itself or on behalf of a gated call inside it."""
    return Stopped(admission.finish("stopped.in-flight" if admission.halted else "stopped.nested"))


def _refusal(decision: Decision, receipt: Entry) -> BaseException:
    if decision.code == "denied.stop-active":
        return Stopped(receipt)
    if decision.outcome == "hold":
        return Held(receipt, decision)
    return (BudgetExhausted if decision.code.startswith("denied.budget.") else Denied)(receipt, decision)


def _steady_clock() -> Callable[[], int]:
    """Unix milliseconds that can't jump when the system clock is adjusted."""
    offset = time.time_ns() - time.monotonic_ns()
    return lambda: (offset + time.monotonic_ns()) // 1_000_000
