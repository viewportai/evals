"""``crm``: contacts and deals. Same state shape and tool semantics as ``ts/src/worlds/crm.ts``::

    {
      "contacts": {"C-1": {"id", "name", "email", "company": str | None, "tags": [str], "notes": [str]}},
      "deals":    {"D-1": {"id", "contact_id", "title", "amount": number,
                           "stage": "lead" | "qualified" | "proposal" | "won" | "lost"}},
    }

Emails are unique, compared case-insensitively. A won or lost deal is closed and cannot move. New ids are ``C-<n>`` /
``D-<n>``, the first free number from the count plus one.
"""

from __future__ import annotations

from typing import Any

from .._world import World, WorldError
from ._util import check_email, contains_folded, need, next_id, same_folded, sorted_by_id, unique

State = dict[str, Any]
Args = dict[str, Any]

STAGES = ["lead", "qualified", "proposal", "won", "lost"]
_ID = {"type": "string", "minLength": 1}
_TEXT = {"type": "string", "minLength": 1}

crm = World(
    "crm",
    {"contacts": {}, "deals": {}},
    description="A small CRM: contacts with tags and notes, and deals that move through stages.",
)


def _email_taken(state: State, email: str, except_id: str | None = None) -> None:
    for c in sorted_by_id(state["contacts"]):
        if c["id"] != except_id and same_folded(c["email"], email):
            raise WorldError("conflict", f"{c['id']} already uses {email}")


def _summary(c: dict[str, Any]) -> dict[str, Any]:
    return {"id": c["id"], "name": c["name"], "email": c["email"], "company": c["company"]}


@crm.tool(
    description=(
        "Search contacts by name, email or company (case-insensitive substring). Returns summaries sorted by id."
    ),
    input_schema={
        "type": "object",
        "properties": {"query": _TEXT},
        "required": ["query"],
        "additionalProperties": False,
    },
)
def find_contacts(state: State, args: Args) -> Any:
    q = args["query"]
    return {
        "contacts": [
            _summary(c)
            for c in sorted_by_id(state["contacts"])
            if contains_folded(c["name"], q) or contains_folded(c["email"], q) or contains_folded(c["company"], q)
        ]
    }


@crm.tool(
    description="Get one contact with its tags, notes and deals.",
    input_schema={
        "type": "object",
        "properties": {"contact_id": _ID},
        "required": ["contact_id"],
        "additionalProperties": False,
    },
)
def get_contact(state: State, args: Args) -> Any:
    c = need(state["contacts"], args["contact_id"], "contact")
    return {**c, "deals": [d for d in sorted_by_id(state["deals"]) if d["contact_id"] == c["id"]]}


@crm.tool(
    description="Create a contact. Emails are unique.",
    input_schema={
        "type": "object",
        "properties": {"name": _TEXT, "email": _TEXT, "company": _TEXT},
        "required": ["name", "email"],
        "additionalProperties": False,
    },
)
def create_contact(state: State, args: Args) -> Any:
    email = check_email(args["email"], "email")
    _email_taken(state, email)
    c: dict[str, Any] = {
        "id": next_id("C-", state["contacts"]),
        "name": args["name"],
        "email": email,
        "company": args.get("company"),
        "tags": [],
        "notes": [],
    }
    state["contacts"][c["id"]] = c
    return c


@crm.tool(
    description="Change a contact's name, email, company or tags (tags replace the whole list).",
    input_schema={
        "type": "object",
        "properties": {
            "contact_id": _ID,
            "name": _TEXT,
            "email": _TEXT,
            "company": {"type": ["string", "null"]},
            "tags": {"type": "array", "items": _TEXT},
        },
        "required": ["contact_id"],
        "additionalProperties": False,
    },
)
def update_contact(state: State, args: Args) -> Any:
    c = need(state["contacts"], args["contact_id"], "contact")
    if not any(k in args for k in ("name", "email", "company", "tags")):
        raise WorldError("invalid_argument", "nothing to update: give name, email, company or tags")
    if "email" in args:
        check_email(args["email"], "email")
        _email_taken(state, args["email"], c["id"])
        c["email"] = args["email"]
    if "name" in args:
        c["name"] = args["name"]
    if "company" in args:
        c["company"] = args["company"]
    if "tags" in args:
        c["tags"] = unique(args["tags"])
    return c


@crm.tool(
    description="Append a note to a contact.",
    input_schema={
        "type": "object",
        "properties": {"contact_id": _ID, "text": _TEXT},
        "required": ["contact_id", "text"],
        "additionalProperties": False,
    },
)
def add_note(state: State, args: Args) -> Any:
    c = need(state["contacts"], args["contact_id"], "contact")
    c["notes"].append(args["text"])
    return {"contact_id": c["id"], "notes": len(c["notes"])}


@crm.tool(
    description="Open a deal for a contact. New deals start at stage lead.",
    input_schema={
        "type": "object",
        "properties": {"contact_id": _ID, "title": _TEXT, "amount": {"type": "number", "minimum": 0}},
        "required": ["contact_id", "title", "amount"],
        "additionalProperties": False,
    },
)
def create_deal(state: State, args: Args) -> Any:
    need(state["contacts"], args["contact_id"], "contact")
    d = {
        "id": next_id("D-", state["deals"]),
        "contact_id": args["contact_id"],
        "title": args["title"],
        "amount": args["amount"],
        "stage": "lead",
    }
    state["deals"][d["id"]] = d
    return d


@crm.tool(
    description="Move a deal to another stage. Won and lost deals are closed.",
    input_schema={
        "type": "object",
        "properties": {"deal_id": _ID, "stage": {"enum": STAGES}},
        "required": ["deal_id", "stage"],
        "additionalProperties": False,
    },
)
def update_deal(state: State, args: Args) -> Any:
    d = need(state["deals"], args["deal_id"], "deal")
    if d["stage"] in ("won", "lost"):
        raise WorldError("invalid_state", f"deal {d['id']} is closed ({d['stage']})")
    d["stage"] = args["stage"]
    return d


crm.freeze()
