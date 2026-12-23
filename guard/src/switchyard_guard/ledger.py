"""The train register: one hash-chained line for everything the gate decides.

Arguments and results appear only as fingerprints. Each entry carries the hash of the one
before it, so an edit, a removal or a swap in the middle breaks the chain at that point.
Entries are written before the call they let in begins, so a crash can't hide a call.
"""

from __future__ import annotations

import json
import os
import threading
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, fields, replace
from pathlib import Path
from typing import Any, Literal, Protocol

from .fingerprint import canonical_json, fingerprint

Event = Literal["open", "clear", "hold", "refuse", "end", "stop", "reset", "revoke", "restore", "approve"]
GENESIS = "0" * 64


@dataclass(frozen=True)
class Entry:
    seq: int
    at_ms: int
    event: Event
    code: str
    generation: int
    prev: str = ""
    call: int | None = None
    agent: str | None = None
    tool: str | None = None
    capability: str | None = None
    risk: str | None = None
    cost: int | None = None
    ticket: str | None = None
    policy: str | None = None
    args: str | None = None
    result: str | None = None
    hash: str = ""

    def data(self) -> dict[str, Any]:
        """The entry as written: absent fields are left out rather than written as null."""
        return {f.name: getattr(self, f.name) for f in fields(self) if getattr(self, f.name) is not None}

    def sealed(self, key: bytes | None = None) -> Entry:
        return replace(self, hash=self.expected_hash(key))

    def expected_hash(self, key: bytes | None = None) -> str:
        body = self.data()
        del body["hash"]
        return fingerprint(body, key)


class Ledger(Protocol):
    """Anything that can keep entries in order. The guard calls it under its own lock."""

    def append(self, entry: Entry) -> None: ...

    def entries(self) -> list[Entry]: ...


class MemoryLedger:
    def __init__(self, entries: Iterable[Entry] = ()) -> None:
        self._entries = list(entries)

    def append(self, entry: Entry) -> None:
        self._entries.append(entry)

    def entries(self) -> list[Entry]:
        return list(self._entries)


class LedgerInUse(RuntimeError):
    """Another process is writing this ledger. Two writers would break the chain."""


class JsonlLedger:
    """One JSON object per line, flushed as it is written. `sync=True` also forces every entry
    to disk, which survives a power cut and costs milliseconds per call instead of microseconds."""

    def __init__(self, path: str | Path, *, sync: bool = False) -> None:
        self.path = Path(path)
        self._sync = sync
        self._lock = threading.Lock()
        self._file = self.path.open("a+", encoding="ascii", newline="\n")
        try:
            _lock_file(self._file)
        except OSError as error:
            self._file.close()
            raise LedgerInUse(f"{self.path} is being written by another process") from error

    def append(self, entry: Entry) -> None:
        with self._lock:
            self._file.write(canonical_json(entry.data()) + "\n")
            self._file.flush()
            if self._sync:
                _force_to_disk(self._file.fileno())

    def entries(self) -> list[Entry]:
        return list(read_jsonl(self.path))

    def close(self) -> None:
        with self._lock:
            self._file.close()


class BadEntry(ValueError):
    def __init__(self, line: int, why: str) -> None:
        super().__init__(f"line {line} {why}")
        self.line = line


def read_jsonl(path: str | Path) -> Iterator[Entry]:
    with Path(path).open(encoding="utf-8") as file:
        for number, line in enumerate(file, 1):
            yield parse_entry(line, number)


_FIELDS = {f.name for f in fields(Entry)}
_TEXT = {"event", "code", "prev", "agent", "tool", "capability", "risk", "ticket", "policy", "args", "result", "hash"}


def parse_entry(line: str, number: int) -> Entry:
    try:
        data = json.loads(line)
    except ValueError as error:
        raise BadEntry(number, "is not JSON") from error
    if not isinstance(data, dict) or not {"seq", "at_ms", "event", "code", "generation", "prev", "hash"} <= data.keys():
        raise BadEntry(number, "is not a ledger entry")
    if unknown := data.keys() - _FIELDS:
        raise BadEntry(number, f"has an unknown field, {min(unknown)}")
    for name, value in data.items():
        if isinstance(value, bool) or not isinstance(value, str if name in _TEXT else int):
            raise BadEntry(number, f"has the wrong kind of value in {name}")
    return Entry(**data)


def _force_to_disk(descriptor: int) -> None:
    try:
        import fcntl

        # On macOS, fsync alone stops at the drive's cache. Other systems don't have this.
        fcntl.fcntl(descriptor, getattr(fcntl, "F_FULLFSYNC"))  # noqa: B009
    except (ImportError, AttributeError, OSError):
        os.fsync(descriptor)


def _lock_file(file: Any) -> None:
    try:
        import fcntl
    except ImportError:  # Windows has no fcntl. One writer per file is then up to the caller.
        return
    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
