"""Import a consistent SQLite snapshot into an empty PostgreSQL database atomically."""
import os
import sqlite3
import sys
import unicodedata
from pathlib import Path

import psycopg
from psycopg import sql

TABLES = ('users', 'guests', 'items', 'item_images', 'links', 'reservations', 'saved_wishlists', 'wishlist_outbox', 'wishlist_bot_commands', 'mcp_tokens')
KEYS = {'users': 'username', 'guests': 'name'}


def normalize(s):
    return unicodedata.normalize('NFKC', s).casefold()


def transfer(path, url):
    with sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True) as src, psycopg.connect(url) as dst:
        src.create_collation('UNICODE_NOCASE', lambda a,b: (normalize(a)>normalize(b))-(normalize(a)<normalize(b)))
        src.execute('BEGIN')
        assert src.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
        assert not src.execute('PRAGMA foreign_key_check').fetchall()
        tables = {t for t, in src.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        assert set(TABLES) - {'saved_wishlists', 'wishlist_outbox', 'wishlist_bot_commands', 'mcp_tokens'} <= tables <= set(TABLES)
        dst.execute(Path(__file__).with_name('wishlist-postgres.sql').read_text())
        for t in TABLES:
            if t not in tables:
                continue
            cols = [r[1] for r in src.execute(f'PRAGMA table_info({t})')]
            rows = src.execute(f'SELECT * FROM {t} ORDER BY 1').fetchall()
            key = KEYS.get(t)
            if key:
                rows = [(*row, normalize(row[cols.index(key)])) for row in rows]
                cols.append(key+'_key')
            fields = sql.SQL(',').join(map(sql.Identifier, cols))
            with dst.cursor().copy(sql.SQL('COPY {} ({}) FROM STDIN').format(sql.Identifier(t),fields)) as cp:
                for row in rows:
                    cp.write_row(row)
            actual = dst.execute(sql.SQL('SELECT {} FROM {}').format(fields,sql.Identifier(t)))
            row_key = (lambda row: row[:2]) if t == 'saved_wishlists' else (lambda row: row[0])
            if sorted(actual.fetchall(), key=row_key) != sorted(rows, key=row_key):
                raise ValueError('Content mismatch in '+t)
            if t in ('users','guests','items','links'):
                dst.execute(sql.SQL("SELECT setval(pg_get_serial_sequence(%s,'id'),COALESCE(MAX(id),1),MAX(id) IS NOT NULL) FROM {}").format(sql.Identifier(t)), (t,))
            print(t,len(rows))


if __name__ == '__main__':
    transfer(sys.argv[1],os.environ['DATABASE_URL'])
