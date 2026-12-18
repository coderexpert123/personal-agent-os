#!/usr/bin/env python3
"""List the conversations the operator deleted in the app, or bring one back.

Deleting only hides a conversation (conversation_meta.deleted_at, schema v34);
the app offers Undo for a few seconds and this is the way back after that. It
never deletes. TS twin of the write: src/ledger.ts setConversationDeleted.
"""

from __future__ import annotations

import argparse
import sys

from todos import fail, open_ledger, resolve_operator_tenant


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Conversations deleted in the app.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="Deleted conversations, newest delete first")
    p_restore = sub.add_parser("restore", help="Bring one back into the app")
    p_restore.add_argument("--conversation", required=True, help="Conversation id (vi-...)")
    args = parser.parse_args(argv)

    conn = open_ledger()
    try:
        tenant_id = resolve_operator_tenant(conn)
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(conversation_meta)")}
        if "deleted_at" not in columns:
            fail("ledger is older than this script: restart the server first")
        if args.cmd == "list":
            for row in conn.execute(
                "SELECT m.conversation_id, m.deleted_at, COALESCE(m.title, t.request_text, '') AS title"
                " FROM conversation_meta m LEFT JOIN tasks t"
                " ON t.task_id = m.conversation_id AND t.tenant_id = m.tenant_id"
                " WHERE m.tenant_id = ? AND m.deleted_at IS NOT NULL ORDER BY m.deleted_at DESC",
                (tenant_id,),
            ):
                print(f"{row['conversation_id']}  {row['deleted_at']}  {' '.join(row['title'].split())[:80]}")
            return 0
        with conn:
            cur = conn.execute(
                "UPDATE conversation_meta SET deleted_at = NULL"
                " WHERE conversation_id = ? AND tenant_id = ? AND deleted_at IS NOT NULL",
                (args.conversation, tenant_id),
            )
        if cur.rowcount == 0:
            fail(f"not a deleted conversation: {args.conversation}")
        print(f"restored {args.conversation}")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
