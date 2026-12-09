"""Launch the loopback fixture server from an installed Python application."""

import argparse
import asyncio
import math
import re
import signal
import sys
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

from molecule_api.mock_server import DEFAULT_STATES, create_mock_server


def _port(value: str) -> int:
    try:
        port = float(value)
        if port.is_integer() and 0 <= port <= 65535:
            return int(port)
    except ValueError:
        pass
    print("Invalid --port. Using 4000.", file=sys.stderr)
    return 4000


def _delay(value: str) -> float:
    try:
        delay = float(value)
        if math.isfinite(delay) and delay >= 0:
            return delay
    except ValueError:
        pass
    print("Invalid --delay. Using 0.", file=sys.stderr)
    return 0


def _state(value: str) -> str:
    if value in DEFAULT_STATES:
        return value
    print('Invalid --state. Using "success".', file=sys.stderr)
    return "success"


def _host(value: str) -> str:
    if re.fullmatch(r"[A-Za-z0-9.:-]+|\[[A-Fa-f0-9:.]+\]", value):
        return value.removeprefix("[").removesuffix("]")
    print("Invalid --host. Using 127.0.0.1.", file=sys.stderr)
    return "127.0.0.1"


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="molecule-mock-server",
        description="Serve the application's JSON API fixtures.",
    )
    parser.add_argument("--app", "-a", help="Name of an mlcl workspace app template")
    parser.add_argument("--fixtures-path", "--fixtures", type=Path)
    parser.add_argument("--handlers-path", type=Path)
    parser.add_argument("--port", "-p", type=_port, default=4000)
    parser.add_argument("--host", type=_host, default="127.0.0.1")
    parser.add_argument("--state", "-s", type=_state, default="success")
    parser.add_argument("--delay", "-d", type=_delay, default=0)
    return parser


async def _serve(args: argparse.Namespace) -> None:
    loop = asyncio.get_running_loop()
    stopped = asyncio.Event()
    with suppress(NotImplementedError):
        loop.add_signal_handler(signal.SIGTERM, stopped.set)
    try:
        server = await create_mock_server(
            args.app or "custom",
            fixtures_path=args.fixtures_path,
            handlers_path=args.handlers_path,
            host=args.host,
            port=args.port,
            default_state=args.state,
            default_delay=args.delay,
        )
        try:
            host = f"[{server.host}]" if ":" in server.host else server.host
            print(f"Mock API server running at http://{host}:{server.port}", flush=True)
            await stopped.wait()
        finally:
            await server.close()
    finally:
        with suppress(NotImplementedError):
            loop.remove_signal_handler(signal.SIGTERM)


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if not (args.app or args.fixtures_path):
        print(
            "Error: --app or --fixtures-path is required. Use --help for usage.",
            file=sys.stderr,
        )
        return 1
    try:
        asyncio.run(_serve(args))
    except KeyboardInterrupt:
        return 0
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Failed to start mock server: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
