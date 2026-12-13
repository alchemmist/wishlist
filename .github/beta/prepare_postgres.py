"""Prepare only a disposable Kosm-bound preview before starting the web server."""

import os
from pathlib import Path

import psycopg


def prepare():
    with psycopg.connect(os.environ['KOSM_POSTGRES_DSN']) as db:
        db.execute('SELECT pg_advisory_xact_lock(1464617288)')
        name, role = db.execute('SELECT current_database(), current_user').fetchone()
        if name != role or not name.startswith('kosm_'):
            raise RuntimeError('Expected an isolated Kosm database')
        db.execute('CREATE TABLE IF NOT EXISTS preview_migrations (name text PRIMARY KEY)')
        migrations = Path.cwd() / 'migrations'
        scripts = [migrations / 'wishlist-postgres.sql', *sorted((migrations / 'postgres').glob('*.sql'))]
        for script in scripts:
            if db.execute('INSERT INTO preview_migrations VALUES (%s) ON CONFLICT DO NOTHING RETURNING name', (script.name,)).fetchone():
                db.execute(script.read_text())
        if db.execute("INSERT INTO preview_migrations VALUES ('demo-fixtures-v1') ON CONFLICT DO NOTHING RETURNING name").fetchone():
            owner = db.execute("INSERT INTO users(sub, username, username_key, display_name) VALUES ('preview:demo','demo','demo','Preview Demo') RETURNING id").fetchone()[0]
            for position, title in enumerate(('Sketchbook', 'Trail map')):
                db.execute('INSERT INTO items(owner_id,title,position) VALUES (%s,%s,%s)', (owner, title, position))


if __name__ == '__main__':
    prepare()
