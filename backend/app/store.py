"""Durable module records; a write transaction holds its snapshot through validation."""

from contextlib import closing, contextmanager
from contextvars import ContextVar
import json
import os
from pathlib import Path
import sqlite3

from app.seed import SEED_ROWS


class Store:
    def __init__(self):
        self.path = Path(os.environ.get("WORKBENCH_DB", "runtime/workbench.sqlite3"))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.active = ContextVar("workbench_transaction", default=None)
        with closing(self.connect()) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS modules (name TEXT PRIMARY KEY, records TEXT NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS action_receipts ("
                "request_id TEXT PRIMARY KEY, module TEXT NOT NULL, entry_id INTEGER NOT NULL, "
                "action TEXT NOT NULL, entry TEXT NOT NULL, message TEXT NOT NULL, "
                "created_at TEXT NOT NULL)"
            )
            db.executemany(
                "INSERT OR IGNORE INTO modules VALUES (?,?)",
                [
                    (name, json.dumps(rows, ensure_ascii=False))
                    for name, rows in SEED_ROWS.items()
                ],
            )

    def connect(self):
        return sqlite3.connect(self.path, timeout=10)

    @contextmanager
    def edit(self, module):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            records = self.read(db, module)
            token = self.active.set((db, module, records))
            try:
                yield
                db.execute(
                    "UPDATE modules SET records=? WHERE name=?",
                    (json.dumps(records, ensure_ascii=False), module),
                )
            finally:
                self.active.reset(token)

    @staticmethod
    def read(db, module):
        row = db.execute(
            "SELECT records FROM modules WHERE name=?", (module,)
        ).fetchone()
        return json.loads(row[0]) if row else []

    def module_names(self):
        return sorted(SEED_ROWS)

    def _write_db(self):
        """动作回执与模块记录写在同一事务里，避免回执落后于实际提交。"""
        active = self.active.get()
        if active:
            return active[0]
        return None

    def action_receipt(self, request_id):
        active = self.active.get()
        if active:
            db = active[0]
            row = db.execute(
                "SELECT module, entry_id, action, entry, message FROM action_receipts "
                "WHERE request_id=?",
                (request_id,),
            ).fetchone()
        else:
            with closing(self.connect()) as db:
                row = db.execute(
                    "SELECT module, entry_id, action, entry, message FROM action_receipts "
                    "WHERE request_id=?",
                    (request_id,),
                ).fetchone()
        if row is None:
            return None
        return {
            "module": row[0],
            "entry_id": row[1],
            "action": row[2],
            "entry": json.loads(row[3]),
            "message": row[4],
        }

    def record_action_receipt(self, request_id, module, entry_id, action, entry, message):
        from datetime import datetime, timezone

        now = datetime.now(timezone.utc).isoformat()
        db = self._write_db()
        encoded = json.dumps(entry, ensure_ascii=False)
        if db is not None:
            db.execute(
                "INSERT OR IGNORE INTO action_receipts VALUES (?,?,?,?,?,?,?)",
                (request_id, module, entry_id, action, encoded, message, now),
            )
            return
        with closing(self.connect()) as db, db:
            db.execute(
                "INSERT OR IGNORE INTO action_receipts VALUES (?,?,?,?,?,?,?)",
                (request_id, module, entry_id, action, encoded, message, now),
            )

    def rows(self, module):
        active = self.active.get()
        if active:
            db, current, records = active
            return records if module == current else self.read(db, module)
        with closing(self.connect()) as db:
            return self.read(db, module)

    def find(self, module, entry_id):
        return next((row for row in self.rows(module) if row["id"] == entry_id), None)

    def overview(self):
        with closing(self.connect()) as db:
            modules = []
            for key, encoded in db.execute(
                "SELECT name, records FROM modules ORDER BY name"
            ):
                rows = json.loads(encoded)
                modules.append(
                    dict(
                        name=key,
                        created=len(rows),
                        pending=sum(bool(r.get("pending")) for r in rows),
                        abnormal=sum(bool(r.get("abnormal")) for r in rows),
                    )
                )
        cards = [{"label": "业务模块", "value": len(modules)}]
        for field, label in [
            ("created", "记录总数"),
            ("pending", "待处理"),
            ("abnormal", "异常量"),
        ]:
            cards.append({"label": label, "value": sum(row[field] for row in modules)})
        return {"cards": cards, "modules": modules}


store = Store()
