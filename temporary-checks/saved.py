"""What shows that a data folder is SideLink's, for the scenes that make one up."""
import sqlite3
NUMBER = '01234567-89ab-4cde-8f01-23456789abcd'
OWN_KEY, SHARED_KEY = 'ab' * 32 + ' ' + NUMBER, 'ab' * 32
WINDOW = '{\n  "x": 0,\n  "y": 0,\n  "width": 1360,\n  "height": 900,\n  "isMaximized": false\n}'


def save(folder, apps=None):
    """A small database that knows these app files. In one of a real SideLink they get a line too."""
    (folder / 'uploads').mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(folder / 'sidelink.sqlite')
    db.executescript('CREATE TABLE IF NOT EXISTS apple_accounts (id TEXT); CREATE TABLE IF NOT EXISTS ipas (filename TEXT, file_size INTEGER);')
    needed = [row[1] for row in db.execute('PRAGMA table_info(ipas)') if row[3] or row[5]]
    for name, text in (apps or {}).items():
        (folder / 'uploads' / name).write_text(text)
        values = {**{column: name for column in needed}, 'filename': name, 'file_size': len(text)}
        db.execute(f"INSERT INTO ipas ({', '.join(values)}) VALUES ({', '.join('?' * len(values))})", list(values.values()))
    db.commit(); db.close()
