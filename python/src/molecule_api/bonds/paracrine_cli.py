"""Run the Paracrine mailbox CLI against the same store as the Python bond."""

import argparse
import asyncio
import json
import sqlite3
import sys
from collections.abc import Sequence
from pathlib import Path

from molecule_api.bonds.paracrine_file import FileParacrine
from molecule_api.paracrine import ParacrineQuery, ParacrineSendInput


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="paracrine")
    commands = parser.add_subparsers(dest="command", required=True)
    send = commands.add_parser("send")
    send.add_argument("--from", dest="sender", required=True)
    send.add_argument("--to", dest="recipient", required=True)
    send.add_argument("--subject")
    send.add_argument("--thread")
    send.add_argument("body", nargs="+")
    receive = commands.add_parser("recv")
    receive.add_argument("--for", dest="recipient", required=True)
    receive.add_argument("--since")
    receive.add_argument("--unread", action="store_true")
    receive.add_argument("--prefix")
    ack = commands.add_parser("ack")
    ack.add_argument("--for", dest="recipient", required=True)
    ack.add_argument("messages", nargs="+")
    reads = commands.add_parser("reads")
    reads.add_argument("message")
    commands.add_parser("status")
    return parser


def _render(value: object, as_text: bool, text: str) -> str:
    return (
        text
        if as_text
        else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    )


async def run_cli(
    argv: Sequence[str], *, root_dir: str | Path | None = None
) -> list[str]:
    as_text = "--text" in argv
    args = _parser().parse_args([arg for arg in argv if arg != "--text"])
    store = FileParacrine(root_dir)
    try:
        if args.command == "send":
            item: ParacrineSendInput = {
                "from": args.sender,
                "to": args.recipient,
                "body": " ".join(args.body),
            }
            if args.subject is not None:
                item["subject"] = args.subject
            if args.thread is not None:
                item["threadId"] = args.thread
            message = await store.send(item)
            return [
                _render(message, as_text, f"sent {message['id']} -> {message['to']}")
            ]
        if args.command == "recv":
            query: ParacrineQuery = {"for": args.recipient, "unreadOnly": args.unread}
            if args.since is not None:
                query["since"] = args.since
            if args.prefix is not None:
                query["subjectPrefix"] = args.prefix
            lines = []
            for message in await store.receive(query):
                subject = f" — {message['subject']}" if "subject" in message else ""
                text = f"{message['sentAt']} {message['from']} -> {message['to']}{subject}\n{message['body']}"
                lines.append(_render(message, as_text, text))
            return lines or [_render([], as_text, "(no messages)")]
        if args.command == "ack":
            for identifier in args.messages:
                await store.ack(identifier, args.recipient)
            return [f"acked {len(args.messages)} message(s) for {args.recipient}"]
        if args.command == "reads":
            lines = [
                _render(receipt, as_text, f"read by {receipt['by']} at {receipt['at']}")
                for receipt in await store.reads(args.message)
            ]
            return lines or [_render([], as_text, "(no receipts)")]
        status = await store.status()
        summary = (
            "\n".join(status["unreadableLegacyFiles"]) or "(no unreadable legacy files)"
        )
        return [_render(status, as_text, summary)]
    finally:
        await store.aclose()


def main() -> int:
    try:
        for line in asyncio.run(run_cli(sys.argv[1:])):
            print(line)
    except (ValueError, OSError, RuntimeError, sqlite3.Error) as error:
        print(f"paracrine: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
