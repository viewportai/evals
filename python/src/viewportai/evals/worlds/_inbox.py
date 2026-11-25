"""``inbox``: one mailbox. Same state shape and tool semantics as ``ts/src/worlds/inbox.ts``::

    {
      "address": "me@example.com",            # the mailbox owner, the "from" of sent mail
      "messages": {"M-1": {"id", "thread_id", "folder": "inbox" | "sent" | "archive" | "trash", "from", "to": [str],
                           "subject", "body", "read": bool, "labels": [str]}},
    }

Search skips the trash unless asked. Reading a message marks it read. A reply joins the original's thread; a new
message starts thread ``T-<n>``. Labels are kept sorted and unique.
"""

from __future__ import annotations

from typing import Any

from .._world import World, WorldError
from ._util import check_email, contains_folded, need, next_id, sorted_by_id, unique

State = dict[str, Any]
Args = dict[str, Any]

FOLDERS = ["inbox", "sent", "archive", "trash"]
_ID = {"type": "string", "minLength": 1}

inbox = World(
    "inbox",
    {"address": "me@example.com", "messages": {}},
    description="One mailbox with folders, threads, read state and labels.",
)


def _summary(m: dict[str, Any]) -> dict[str, Any]:
    return {k: m[k] for k in ("id", "thread_id", "folder", "from", "subject", "read", "labels")}


@inbox.tool(
    description=(
        "Search messages by text in from, subject or body (case-insensitive). Skips the trash unless folder is trash."
    ),
    input_schema={
        "type": "object",
        "properties": {"query": {"type": "string"}, "folder": {"enum": FOLDERS}, "unread": {"type": "boolean"}},
        "additionalProperties": False,
    },
)
def search_emails(state: State, args: Args) -> Any:
    folder = args.get("folder")
    unread = args.get("unread")
    query = args.get("query")
    return {
        "messages": [
            _summary(m)
            for m in sorted_by_id(state["messages"])
            if (m["folder"] != "trash" if folder is None else m["folder"] == folder)
            and (unread is None or m["read"] is (not unread))
            and (
                query is None
                or contains_folded(m["from"], query)
                or contains_folded(m["subject"], query)
                or contains_folded(m["body"], query)
            )
        ]
    }


@inbox.tool(
    description="Read a message in full. Marks it read.",
    input_schema={
        "type": "object",
        "properties": {"message_id": _ID},
        "required": ["message_id"],
        "additionalProperties": False,
    },
)
def read_email(state: State, args: Args) -> Any:
    m = need(state["messages"], args["message_id"], "message")
    m["read"] = True
    return m


@inbox.tool(
    description="Send a message. With reply_to, it joins that message's thread.",
    input_schema={
        "type": "object",
        "properties": {
            "to": {"type": "array", "items": {"type": "string"}, "minItems": 1},
            "subject": {"type": "string"},
            "body": {"type": "string"},
            "reply_to": _ID,
        },
        "required": ["to", "subject", "body"],
        "additionalProperties": False,
    },
)
def send_email(state: State, args: Args) -> Any:
    to: list[str] = args["to"]
    for x in to:
        check_email(x, "to")
    threads = {m["thread_id"]: True for m in state["messages"].values()}
    reply_to = args.get("reply_to")
    thread_id = (
        next_id("T-", threads) if reply_to is None else need(state["messages"], reply_to, "message")["thread_id"]
    )
    m = {
        "id": next_id("M-", state["messages"]),
        "thread_id": thread_id,
        "folder": "sent",
        "from": state["address"],
        "to": unique(to),
        "subject": args["subject"],
        "body": args["body"],
        "read": True,
        "labels": [],
    }
    state["messages"][m["id"]] = m
    return {"id": m["id"], "thread_id": thread_id}


@inbox.tool(
    description="Move a message to the archive.",
    input_schema={
        "type": "object",
        "properties": {"message_id": _ID},
        "required": ["message_id"],
        "additionalProperties": False,
    },
)
def archive_email(state: State, args: Args) -> Any:
    m = need(state["messages"], args["message_id"], "message")
    if m["folder"] == "trash":
        raise WorldError("invalid_state", f"message {m['id']} is in the trash")
    m["folder"] = "archive"
    return _summary(m)


@inbox.tool(
    description="Add a label to a message.",
    input_schema={
        "type": "object",
        "properties": {"message_id": _ID, "label": {"type": "string", "minLength": 1}},
        "required": ["message_id", "label"],
        "additionalProperties": False,
    },
)
def label_email(state: State, args: Args) -> Any:
    m = need(state["messages"], args["message_id"], "message")
    m["labels"] = sorted({*m["labels"], args["label"]})
    return _summary(m)


inbox.freeze()
