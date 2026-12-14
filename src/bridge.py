"""Local photo metadata helper. Browsing opens the rebuildable index mode=ro.

One JSON request on stdin, one JSON response on stdout. No shell execution.
The index and undo journal live in the plugin's local data directory.
"""
import base64
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

COLORS = ['None', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Magenta', 'Gray', 'Black', 'White']
PICKS = ['None', 'Rejected', 'Pending', 'Accepted']
EDITABLE = {'rating', 'color', 'pick', 'title', 'caption', 'addTags', 'removeTags'}


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.photo-', suffix='.json')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(value, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def journal_paths(directory):
    # Both AppleDouble companions and unfinished atomic writes have dot-prefixed names.
    return directory.glob('[!.]*.json')


def digest(path):
    if not Path(path).exists():
        return None
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def exiftool_path(configured=''):
    candidates = [configured] if configured else []
    candidates += [shutil.which('exiftool'), '/opt/homebrew/bin/exiftool', '/usr/local/bin/exiftool']
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return str(Path(candidate).resolve())
    raise ValueError('ExifTool was not found. Install ExifTool or choose its executable in Coherence Photo settings.')


def run_exif(tool, args, timeout=90):
    # UTF-8 arguments on stdin avoid Windows command-line code-page conversion.
    # CSTR lines preserve literal backslashes and multiline captions as one argument.
    lines = []
    for argument in args:
        value = str(argument)
        if '\0' in value: raise ValueError('Metadata arguments cannot contain a null character.')
        value = value.replace('\\', '\\\\').replace('\n', '\\n').replace('\r', '\\r').replace('\t', '\\t')
        lines.append('#[CSTR]' + value)
    return subprocess.run([tool, '-charset', 'UTF8', '-charset', 'filename=UTF8', '-@', '-'],
                          input=('\n'.join(lines) + '\n').encode('utf-8'), capture_output=True, timeout=timeout)


def exif(tool, args, binary=False):
    result = run_exif(tool, args)
    if result.returncode:
        raise ValueError(result.stderr.decode('utf-8', 'replace').strip() or 'ExifTool could not process the file.')
    return result.stdout if binary else result.stdout.decode('utf-8', 'replace')


def read_photo_metadata(tool, paths):
    """ExifTool may return 1 with useful JSON plus per-file Error records."""
    fields = ['TagsList', 'HierarchicalSubject', 'Subject', 'Keywords', 'Rating', 'ColorLabel', 'PickLabel',
              'DateTimeOriginal', 'CreateDate', 'ImageWidth', 'ImageHeight', 'FileType', 'Model', 'LensModel',
              'Lens', 'Title', 'Description', 'GPSLatitude', 'GPSLongitude']
    result = run_exif(tool, ['-j', '-n', '-d', '%Y-%m-%dT%H:%M:%S',
                            *['-' + f for f in fields], '-Error', '-Warning', *map(str, paths)], timeout=120)
    try:
        records = json.loads(result.stdout)
        if not isinstance(records, list) or not records:
            raise ValueError('No metadata records returned')
    except (ValueError, TypeError) as error:
        raise ValueError('ExifTool could not read this batch: ' + result.stderr.decode('utf-8', 'replace').strip()) from error
    return records


def metadata_batches(tool, changed):
    # Keep only four batches in flight, regardless of collection size.
    from concurrent.futures import ThreadPoolExecutor
    from collections import deque
    def bounded_chunks():
        chunk, length = [], 0
        for entry in changed:
            size = len(str(entry[0]).encode('utf-16-le')) // 2 + 4
            if chunk and (len(chunk) >= 256 or length + size > 20000):
                yield chunk
                chunk, length = [], 0
            chunk.append(entry); length += size
        if chunk: yield chunk
    chunks = iter(bounded_chunks())
    with ThreadPoolExecutor(max_workers=4) as pool:
        pending = deque()
        def submit():
            chunk = next(chunks, None)
            if chunk is not None: pending.append((chunk, pool.submit(read_photo_metadata, tool, [p[0] for p in chunk])))
        for _ in range(4): submit()
        while pending:
            chunk, result = pending.popleft()
            yield chunk, result.result()
            submit()


def listify(value):
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


PHOTO_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp', '.avif', '.heic', '.heif', '.gif', '.bmp', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.pef'}


def visible_photo_name(name, show_hidden):
    if not name.startswith('.'):
        return True
    # Staged edits are private working copies, even when hidden photos are shown.
    return show_hidden and not name.startswith(('.photo-workspace-', '.photo-edit-', '.photo-undo-'))


# Catalog browsing must never implicitly walk a collection or wake a missing disk.
LOCAL_ACTIONS = {'catalog', 'query', 'photo', 'tag-ids', 'pending', 'queue-tags',
                 'discard-tags', 'pixel-state', 'advanced-person-names'}


def volume_id(root):
    if sys.platform != 'darwin' or not str(root).startswith('/Volumes/'):
        return ''
    mount = Path(*Path(root).parts[:3])
    if not os.path.ismount(mount):
        return ''
    # Ask the mounted filesystem directly. diskutil can wait minutes on a
    # busy exFAT drive even when the mounted volume UUID is already cached.
    import ctypes
    import struct
    # Darwin sys/attr.h: ATTR_BIT_MAP_COUNT, ATTR_VOL_INFO | ATTR_VOL_UUID.
    attrs = struct.pack('=HHIIIII', 5, 0, 0, 0x80040000, 0, 0, 0)
    data = ctypes.create_string_buffer(20)
    getattrs = ctypes.CDLL(None).getattrlist
    getattrs.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_ulong]
    if getattrs(os.fsencode(mount), attrs, data, len(data), 0) or struct.unpack_from('=I', data.raw)[0] != 20:
        return ''
    return str(uuid.UUID(bytes=data.raw[4:])).upper()


def check_source(settings):
    if settings.get('workOffline'):
        raise ValueError('Work offline is enabled. Reconnect before accessing originals.')
    root = Path(settings['photoFolder']).expanduser().absolute()
    expected = settings.get('volumeIds', {}).get(str(root))
    if not root.is_dir() or (expected and volume_id(root) != expected):
        raise ValueError('Photo library offline. Connect the original drive to continue.')
    return root.resolve()


def folder_request(request, scan=False):
    """The index and edit history are local even when the originals are offline."""
    settings = dict(request.get('settings', {}))
    if not settings.get('photoFolder'):
        raise ValueError('Choose an existing photo folder in settings, then click Scan photos.')
    local = request.get('action') in LOCAL_ACTIONS and not scan
    root = Path(os.path.abspath(os.path.expanduser(settings['photoFolder']))) if local else check_source(settings)
    if local and not str(root).startswith('/Volumes/'):
        root = root.resolve()
    key = hashlib.sha256(str(root).encode()).hexdigest()[:24]
    directory = Path(request['dataDir']) / 'folder-indexes'
    directory.mkdir(parents=True, exist_ok=True)
    db = directory / (key + '.db')
    report = None
    if not db.exists() and request.get('action') not in ('scan', None):
        raise ValueError('No local catalog yet. Connect the photo drive and click Scan photos.')
    if scan or not db.exists():
        tool = exiftool_path(settings.get('exiftoolPath', ''))
        conn = sqlite3.connect(db, timeout=30)
        try:
            conn.executescript('''
            CREATE TABLE IF NOT EXISTS Settings (keyword TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE IF NOT EXISTS AlbumRoots (id INTEGER PRIMARY KEY,label TEXT,status INTEGER,type INTEGER,identifier TEXT,specificPath TEXT);
            CREATE TABLE IF NOT EXISTS Albums (id INTEGER PRIMARY KEY,albumRoot INTEGER,relativePath TEXT UNIQUE);
            CREATE TABLE IF NOT EXISTS Images (id INTEGER PRIMARY KEY AUTOINCREMENT,album INTEGER,name TEXT,status INTEGER,category INTEGER,fileSize INTEGER);
            CREATE TABLE IF NOT EXISTS ImageInformation (imageid INTEGER PRIMARY KEY,rating INTEGER,creationDate TEXT,width INTEGER,height INTEGER,format TEXT);
            CREATE TABLE IF NOT EXISTS ImageMetadata (imageid INTEGER PRIMARY KEY,model TEXT,lens TEXT);
            CREATE TABLE IF NOT EXISTS ImageComments (id INTEGER PRIMARY KEY,imageid INTEGER,type INTEGER,language TEXT,comment TEXT);
            CREATE TABLE IF NOT EXISTS ImagePositions (imageid INTEGER PRIMARY KEY,latitudeNumber REAL,longitudeNumber REAL);
            CREATE TABLE IF NOT EXISTS Tags (id INTEGER PRIMARY KEY,pid INTEGER,name TEXT,UNIQUE(pid,name));
            CREATE TABLE IF NOT EXISTS ImageTags (imageid INTEGER,tagid INTEGER,UNIQUE(imageid,tagid));
            CREATE TABLE IF NOT EXISTS FolderFiles (path TEXT PRIMARY KEY,imageid INTEGER,stamp TEXT);
            CREATE INDEX IF NOT EXISTS images_by_album ON Images(album);
            CREATE INDEX IF NOT EXISTS tags_by_image ON ImageTags(imageid);
            CREATE INDEX IF NOT EXISTS comments_by_image ON ImageComments(imageid);
            ''')
            conn.execute('BEGIN IMMEDIATE')
            conn.execute("INSERT OR REPLACE INTO Settings VALUES ('DBVersion','Photo Workspace folder index 1')")
            conn.execute('INSERT OR REPLACE INTO AlbumRoots VALUES (1,?,0,1,?,?)', (root.name, 'photo-workspace-folder:' + key, str(root)))
            def tag_id(path):
                parent = 0
                for part in path.split('/'):
                    if not part.strip():
                        continue
                    conn.execute('INSERT OR IGNORE INTO Tags(pid,name) VALUES (?,?)', (parent, part))
                    parent = conn.execute('SELECT id FROM Tags WHERE pid=? AND name=?', (parent, part)).fetchone()[0]
                return parent
            partial = request.get('scanFolder')
            start = Path(partial).resolve(strict=True) if partial else root
            if not start.is_relative_to(root) or not start.is_dir() or any(
                    item.startswith('.') for item in start.relative_to(root).parts):
                raise ValueError('Choose a visible folder inside this library.')
            prefix = start.relative_to(root).as_posix() + '/' if start != root else ''
            rows = conn.execute('SELECT path,imageid,stamp FROM FolderFiles WHERE path >= ? AND path < ?',
                                (prefix, prefix[:-1] + '0')) if prefix else conn.execute('SELECT path,imageid,stamp FROM FolderFiles')
            known = {p: (iid, stamp) for p, iid, stamp in rows
                     if not partial or '/' not in p[len(prefix):]}
            def fail_walk(error):
                raise error  # An unreadable directory must never look like a deletion.
            seen, changed = set(), []
            for base, dirs, names in os.walk(start, followlinks=False, onerror=fail_walk):
                dirs[:] = [] if partial else [d for d in dirs if not d.startswith('.') and not (Path(base) / d).is_symlink()]
                for name in names:
                    path = Path(base) / name
                    if not visible_photo_name(name, settings.get('showHiddenPhotos', False)) or path.suffix.lower() not in PHOTO_EXTENSIONS or path.is_symlink():
                        continue
                    rel = path.relative_to(root).as_posix()
                    stat = path.stat()
                    stamp = str(stat.st_mtime_ns) + ':' + str(stat.st_size)
                    sidecar = Path(str(path) + '.xmp') if settings.get('sidecarNaming', 'full') == 'full' else path.with_suffix('.xmp')
                    if settings.get('writeMode') == 'sidecar' and sidecar.is_file():
                        stamp += ':' + str(sidecar.stat().st_mtime_ns)
                    seen.add(rel)
                    if rel in known and known[rel][1] == stamp:
                        conn.execute('UPDATE Images SET status=1 WHERE id=?', (known[rel][0],))
                    else:
                        changed.append((path, rel, stamp, sidecar))
            errors = []
            read_count = 0
            processed = 0
            for chunk, records in metadata_batches(tool, changed):
                processed += len(chunk)
                by_path = {str(Path(m['SourceFile']).resolve()): m for m in records}
                for path, rel, stamp, sidecar in chunk:
                    m = by_path.get(str(path.resolve()), {})
                    if not m or m.get('Error'):
                        errors.append(rel + ': ' + str(m.get('Error', 'Metadata unavailable')))
                        continue
                    if settings.get('writeMode') == 'sidecar' and sidecar.is_file():
                        m.update(json.loads(exif(tool, ['-j', '-n', str(sidecar)]))[0])
                    album = '/' + path.parent.relative_to(root).as_posix().removeprefix('.')
                    conn.execute('INSERT OR IGNORE INTO Albums(albumRoot,relativePath) VALUES (1,?)', (album,))
                    aid = conn.execute('SELECT id FROM Albums WHERE relativePath=?', (album,)).fetchone()[0]
                    if rel in known:
                        iid = known[rel][0]
                        conn.execute('UPDATE Images SET album=?,name=?,status=1,fileSize=? WHERE id=?', (aid, path.name, path.stat().st_size, iid))
                    else:
                        iid = conn.execute('INSERT INTO Images(album,name,status,category,fileSize) VALUES (?,?,1,1,?)', (aid, path.name, path.stat().st_size)).lastrowid
                    def number(key, default=0):
                        try: return int(m.get(key, default))
                        except (TypeError, ValueError): return default
                    conn.execute('INSERT OR REPLACE INTO ImageInformation VALUES (?,?,?,?,?,?)', (iid, max(0, min(5, number('Rating'))), m.get('DateTimeOriginal', m.get('CreateDate')), number('ImageWidth'), number('ImageHeight'), m.get('FileType', path.suffix[1:].upper())))
                    conn.execute('INSERT OR REPLACE INTO ImageMetadata VALUES (?,?,?)', (iid, str(m.get('Model', '')), str(m.get('LensModel', m.get('Lens', '')))))
                    conn.execute('DELETE FROM ImageComments WHERE imageid=?', (iid,))
                    for kind, field in [(3, 'Title'), (1, 'Description')]:
                        conn.execute('INSERT INTO ImageComments(imageid,type,language,comment) VALUES (?,?,?,?)', (iid, kind, 'x-default', str(m.get(field, ''))))
                    conn.execute('INSERT OR REPLACE INTO ImagePositions VALUES (?,?,?)', (iid, m.get('GPSLatitude'), m.get('GPSLongitude')))
                    conn.execute('DELETE FROM ImageTags WHERE imageid=?', (iid,))
                    tags = {str(t).strip() for t in listify(m.get('TagsList')) if str(t).strip()} | {str(t).replace('|', '/') for t in listify(m.get('HierarchicalSubject'))}
                    leaves = {t.split('/')[-1] for t in tags}
                    tags.update(str(t).strip() for t in listify(m.get('Subject')) + listify(m.get('Keywords')) if str(t).strip() and str(t) not in leaves)
                    for field, prefix, names in [('ColorLabel', 'Color Label ', COLORS), ('PickLabel', 'Pick Label ', PICKS)]:
                        value = number(field)
                        if 0 < value < len(names): tags.add('_Digikam_Internal_Tags_/' + prefix + names[value])
                    for tag in tags:
                        conn.execute('INSERT OR IGNORE INTO ImageTags VALUES (?,?)', (iid, tag_id(tag)))
                    conn.execute('INSERT OR REPLACE INTO FolderFiles VALUES (?,?,?)', (rel, iid, stamp))
                    read_count += 1
                conn.commit()
                print('PW_PROGRESS ' + json.dumps({'processed': processed, 'total': len(changed), 'errors': len(errors)}), file=sys.stderr, flush=True)
                conn.execute('BEGIN IMMEDIATE')
            check_source(settings)
            for rel, (iid, _) in known.items():
                if rel not in seen: conn.execute('UPDATE Images SET status=0 WHERE id=?', (iid,))
            conn.commit()
            report = {'found': len(seen), 'read': read_count, 'unchanged': len(seen) - len(changed), 'failed': len(errors), 'errors': errors[:20]}
            if not partial:
                atomic_json(directory / (key + '.scan.json'), report)
        finally:
            conn.close()
    return {**request, 'settings': settings, 'indexPath': str(db), 'catalogRoot': root, 'scanReport': report}


class UnsupportedEmbeddedFormat(ValueError):
    pass


def apply_tags(tags, patch):
    return sorted((set(tags) | set(patch.get('addTags', []))) - set(patch.get('removeTags', [])))


def validate_tags(patch):
    for key in ['addTags', 'removeTags']:
        if key in patch:
            if not isinstance(patch[key], list) or any(not isinstance(t, str) or not t.strip() or any(not part.strip() for part in t.split('/')) or '|' in t or '\n' in t or '\r' in t for t in patch[key]):
                raise ValueError('Tags must have nonempty hierarchy components and cannot contain | or newlines.')



def tag_change_patch(tags, change):
    old, new = change['from'], change.get('to')
    if not isinstance(old, str) or not old.strip() or (new is not None and (not isinstance(new, str) or not new.strip())):
        raise ValueError('Invalid tag change')
    sources = change.get('fromTags', [old])
    if not sources or any(not isinstance(t, str) or not t.strip() for t in sources) or (len(sources) > 1 and new is not None): raise ValueError('Invalid batch tag deletion')
    matches = [tag for tag in tags if any(tag == source or (change.get('descendants', True) and tag.startswith(source + '/')) for source in sources)]
    if not matches:
        return None
    return {'removeTags': matches, 'addTags': [new + tag[len(old):] for tag in matches] if new else []}



class Catalog:
    def __init__(self, request):
        self.request = request
        self.settings = request.get('settings', {})
        self.db = Path(request['indexPath']).resolve()
        if not self.db.is_file():
            raise ValueError('The local photo index is missing. Scan your photo folder in settings.')
        self.conn = sqlite3.connect(self.db.as_uri() + '?mode=ro', uri=True, timeout=5)
        self.conn.row_factory = sqlite3.Row
        required = {'Images', 'Albums', 'AlbumRoots', 'Tags', 'ImageTags', 'ImageInformation', 'Settings'}
        tables = {r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not required.issubset(tables):
            raise ValueError('The local photo index is incompatible. Restore its backup or rebuild it from the photo folder.')
        self.tables = tables
        self.roots = [dict(r) for r in self.conn.execute('SELECT id,label,status,type,identifier,specificPath FROM AlbumRoots')]
        identity = str(self.db) + json.dumps([(r['id'], r['identifier'], r['specificPath']) for r in self.roots])
        self.key = hashlib.sha256(identity.encode()).hexdigest()[:24]
        # A migrated catalog keeps its links, per-image settings and undo namespace.
        saved = self.conn.execute("SELECT value FROM Settings WHERE keyword='CoherenceCatalogId'").fetchone()
        if saved and len(saved[0]) == 24 and all(c in '0123456789abcdef' for c in saved[0]):
            self.key = saved[0]
        self.local = request.get('action') in LOCAL_ACTIONS
        self.data = Path(request.get('dataDir', tempfile.gettempdir())) / self.key
        self.journal = self.data / 'journal'
        self.locations_path = self.data / 'locations.json'
        self.locations = json.loads(self.locations_path.read_text()) if self.locations_path.exists() else {}
        self.trash_paths = self.data / 'trashed-paths.json'
        if request.get('action') in ('scan', 'recover', None) and self.trash_paths.exists():
            restored = json.loads(self.trash_paths.read_text())
            for iid, path in restored.items():
                if self.locations.get(iid, '') is None and Path(path).is_file():
                    self.locations[iid] = path
                    atomic_json(self.locations_path, self.locations)
        self.state_path = self.data / 'pending.json'
        self.pending = json.loads(self.state_path.read_text('utf-8')) if self.state_path.exists() else {}
        self.tag_rows = {r['id']: dict(r) for r in self.conn.execute('SELECT id,pid,name FROM Tags')}
        self.tags = {}
        self.internal = {}
        for tid, row in self.tag_rows.items():
            parts, seen, current = [], set(), tid
            while current in self.tag_rows and current not in seen:
                seen.add(current)
                t = self.tag_rows[current]
                parts.insert(0, t['name'])
                current = t['pid']
            if parts and parts[0] in ['_Photo_Workspace_Labels_', '_Digikam_Internal_Tags_']:
                self.internal[row['name']] = tid
            elif parts:
                self.tags[tid] = '/'.join(parts)
        # TEMP is writable; main remains protected by SQLite's read-only connection.
        show_hidden = self.settings.get('showHiddenPhotos', False)
        self.conn.create_function('photo_name_visible', 1, lambda name: visible_photo_name(name, show_hidden))
        excluded = [str(int(iid)) for iid, path in self.locations.items()
                    if path is None or not visible_photo_name(os.path.basename(path), show_hidden)]
        self.conn.execute('CREATE TEMP VIEW visible_images AS SELECT * FROM Images WHERE status=1 AND category=1 '
                          'AND photo_name_visible(name) AND id NOT IN (' + (','.join(excluded) or '-1') + ')')
        self.conn.execute('CREATE TEMP TABLE overlay (imageid INTEGER PRIMARY KEY, rating INTEGER, color INTEGER, pick INTEGER, title TEXT, caption TEXT, tags TEXT)')
        for iid, value in self.pending.items():
            m = value['metadata']
            self.conn.execute('INSERT INTO overlay VALUES (?,?,?,?,?,?,?)', (int(iid), m['rating'], m['color'], m['pick'], m.get('title', ''), m.get('caption', ''), json.dumps(m['tags'])))
        # Drafts affect browsing only. Writers must always start with saved metadata.
        self.drafts = {}
        if 'TagDrafts' in tables and request.get('action') in ('catalog', 'scan', 'query', 'photo', 'tag-ids'):
            patches = {iid: json.loads(value) for iid, value in self.conn.execute('SELECT imageid,patch FROM TagDrafts')}
            bases = self.saved_tags(patches)
            for iid, patch in patches.items():
                tags = apply_tags(bases[iid], patch)
                self.drafts[iid] = tags
                self.conn.execute('INSERT INTO overlay(imageid,tags) VALUES (?,?) ON CONFLICT(imageid) DO UPDATE SET tags=excluded.tags',
                                  (iid, json.dumps(tags)))
        # Finish the TEMP overlay transaction so a file move can update the index
        # through its separate writer even when metadata undo records exist.
        self.conn.commit()
        self.conn.execute('PRAGMA query_only=ON')

    def saved_tags(self, ids):
        result = {iid: set() for iid in ids}
        for iid, tid in self.conn.execute('SELECT imageid,tagid FROM ImageTags WHERE imageid IN (SELECT value FROM json_each(?))',
                                          (json.dumps(list(ids)),)):
            if tid in self.tags:
                result[iid].add(self.tags[tid])
        for iid in result:
            if str(iid) in self.pending:
                result[iid] = set(self.pending[str(iid)]['metadata']['tags'])
        return result

    def queue_tags(self, ids, patch, change=None):
        # IDs follow moves and renames in this collection. No originals are opened.
        ids = list(dict.fromkeys(map(int, ids)))
        edits = []
        with closing(sqlite3.connect(self.db, timeout=30)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('CREATE TABLE IF NOT EXISTS TagDrafts (imageid INTEGER PRIMARY KEY, patch TEXT NOT NULL)')
            bases = self.saved_tags(ids)
            visible = {row[0] for row in self.conn.execute('SELECT id FROM visible_images WHERE id IN (SELECT value FROM json_each(?))',
                                                            (json.dumps(ids),))}
            if len(visible) != len(ids):
                raise ValueError('Some selected photos are unavailable. Refresh the selection and try again.')
            for iid in ids:
                row = db.execute('SELECT patch FROM TagDrafts WHERE imageid=?', (iid,)).fetchone()
                before = apply_tags(bases[iid], json.loads(row[0]) if row else {})
                update = tag_change_patch(before, change) if change else patch
                if not update:
                    continue
                if not set(update) <= {'addTags', 'removeTags'}:
                    raise ValueError('Only tags can be queued.')
                validate_tags(update)
                after = apply_tags(before, update)
                delta = {'addTags': sorted(set(after) - bases[iid]), 'removeTags': sorted(bases[iid] - set(after))}
                queued = bool(delta['addTags'] or delta['removeTags'])
                if queued:
                    db.execute('INSERT OR REPLACE INTO TagDrafts VALUES (?,?)', (iid, json.dumps(delta)))
                else:
                    db.execute('DELETE FROM TagDrafts WHERE imageid=?', (iid,))
                edits.append(dict(id=iid, before=before, tags=after, queued=queued))
        return edits

    def remove_drafts(self, ids):
        if ids and 'TagDrafts' in self.tables:
            with closing(sqlite3.connect(self.db, timeout=30)) as db, db:
                db.executemany('DELETE FROM TagDrafts WHERE imageid=?', [(iid,) for iid in ids])

    def root_path(self, root):
        return self.request.get('catalogRoot') or Path(self.settings['photoFolder']).expanduser().resolve()

    def path(self, row, require=False):
        root = next((r for r in self.roots if r['id'] == row['rootId']), None)
        base = self.root_path(root) if root else None
        if base is None:
            if require:
                raise ValueError('Choose an available photo folder in Coherence Photo settings.')
            return None
        override = self.locations.get(str(row['id']))
        if override:
            result = Path(os.path.abspath(override)) if self.local else Path(override).resolve()
            if not any(self.root_path(root) and result.is_relative_to(self.root_path(root)) for root in self.roots): raise ValueError('Stored photo location is outside the collection.')
            if require and not result.is_file(): raise ValueError('Photo is offline or missing.')
            return str(result)
        relative = row['relativePath'].replace('\\', '/').lstrip('/')
        candidate = base / relative / row['name']
        result = Path(os.path.abspath(candidate)) if self.local else candidate.resolve()
        if not result.is_relative_to(base):
            raise ValueError('Photo path escapes its configured collection root.')
        if require and not result.is_file():
            raise ValueError('Photo is offline or missing. Connect the drive and check its collection mapping.')
        return str(result)

    def label_expr(self, prefix, names):
        clauses = []
        for index, name in enumerate(names):
            if index and prefix + name in self.internal:
                tid = self.internal[prefix + name]
                clauses.append(f'WHEN EXISTS(SELECT 1 FROM ImageTags lt WHERE lt.imageid=i.id AND lt.tagid={int(tid)}) THEN {index}')
        return '(CASE ' + ' '.join(clauses) + ' ELSE 0 END)' if clauses else '0'

    def base_sql(self):
        color = self.label_expr('Color Label ', COLORS)
        pick = self.label_expr('Pick Label ', PICKS)
        title = "COALESCE((SELECT comment FROM ImageComments WHERE imageid=i.id AND type=3 ORDER BY CASE WHEN language='x-default' THEN 0 ELSE 1 END,id LIMIT 1),'')" if 'ImageComments' in self.tables else "''"
        caption = "COALESCE((SELECT comment FROM ImageComments WHERE imageid=i.id AND type=1 ORDER BY CASE WHEN language='x-default' THEN 0 ELSE 1 END,id LIMIT 1),'')" if 'ImageComments' in self.tables else "''"
        camera = 'm.model' if 'ImageMetadata' in self.tables else "''"
        lens = 'm.lens' if 'ImageMetadata' in self.tables else "''"
        gps = '(p.latitudeNumber IS NOT NULL AND p.longitudeNumber IS NOT NULL)' if 'ImagePositions' in self.tables else '0'
        return f'''SELECT i.id,i.name,i.album AS albumId,i.fileSize,a.albumRoot AS rootId,a.relativePath,
          COALESCE(o.rating,info.rating,0) AS rating,COALESCE(o.color,{color}) AS color,
          COALESCE(o.pick,{pick}) AS pick,info.creationDate AS date,info.width,info.height,info.format,
          {camera} AS camera,{lens} AS lens,{gps} AS hasGps,
          COALESCE(o.title,{title}) AS title,COALESCE(o.caption,{caption}) AS caption,
          o.tags AS overlayTags
          FROM visible_images i JOIN Albums a ON a.id=i.album
          LEFT JOIN ImageInformation info ON info.imageid=i.id
          LEFT JOIN overlay o ON o.imageid=i.id
          {'LEFT JOIN ImageMetadata m ON m.imageid=i.id' if 'ImageMetadata' in self.tables else ''}
          {'LEFT JOIN ImagePositions p ON p.imageid=i.id' if 'ImagePositions' in self.tables else ''}
          '''

    def decorate(self, rows):
        if not rows:
            return []
        ids = [r['id'] for r in rows]
        placeholders = ','.join('?' for _ in ids)
        paths = {}
        for row in self.conn.execute(f'SELECT imageid,tagid FROM ImageTags WHERE imageid IN ({placeholders})', ids):
            if row['tagid'] in self.tags:
                paths.setdefault(row['imageid'], []).append(self.tags[row['tagid']])
        # Use the index's scan stamp so a cache hit needs no stat of the original.
        indexed_paths = [r['relativePath'].strip('/') + '/' + r['name'] for r in rows]
        stamps = dict(self.conn.execute(f'SELECT imageid,stamp FROM FolderFiles WHERE path IN ({placeholders})',
                                        [path.lstrip('/') for path in indexed_paths]))
        result = []
        for item in rows:
            row = dict(item)
            row['tags'] = sorted(json.loads(row.pop('overlayTags'))) if row['overlayTags'] is not None else sorted(paths.get(row['id'], []))
            row['pending'] = str(row['id']) in self.pending
            if row['id'] in stamps:
                edit = self.pending.get(str(row['id']), {})
                row['thumbnailRevision'] = stamps[row['id']] + ':' + edit.get('hash', '')
            row['path'] = self.path(row)
            if str(row['id']) in self.locations and row['path']: row['name'] = Path(row['path']).name
            result.append(row)
        return result

    def photo(self, image_id):
        row = self.conn.execute('SELECT * FROM (' + self.base_sql() + ') WHERE id=?', (int(image_id),)).fetchone()
        if not row:
            raise ValueError('The photo is no longer present in this catalog.')
        return self.decorate([row])[0]

    def photo_folder(self, root_id, relative, image_id):
        override = self.locations.get(str(image_id))
        if override: return os.path.normcase(os.path.dirname(os.path.abspath(override)))
        if not hasattr(self, '_folder_roots'):
            self._folder_roots = {r['id']: self.root_path(r) for r in self.roots}
        root = self._folder_roots.get(root_id)
        return os.path.normcase(os.path.abspath(os.path.join(str(root), relative.replace('\\', '/').lstrip('/')))) if root else ''

    def query(self, filters, exclude_ids=None):
        conditions, params = [], []
        if exclude_ids:
            conditions.append('id NOT IN (SELECT value FROM json_each(?))')
            params.append(json.dumps(exclude_ids))
        for key, column in [('rootId', 'rootId'), ('albumId', 'albumId')]:
            if filters.get(key) not in (None, ''):
                conditions.append(column + '=?')
                params.append(int(filters[key]))
        group = ''
        if filters.get('folderAbsolute'):
            folder = os.path.abspath(filters['folderAbsolute'])
            if not folder.startswith('/Volumes/'):
                folder = str(Path(folder).resolve())
            # Windows resolves short names and restores the original case.
            # Normalize after resolution to match photo_folder's lookup keys.
            folder = os.path.normcase(folder)
            prefix = folder.rstrip(os.sep) + os.sep
            recursive = filters.get('folderRecursive', True)
            def matches(path):
                return path == folder or (recursive and path.startswith(prefix))

            # Resolve folder membership and depth-first order once per album.
            albums = {aid: self.photo_folder(root, rel, None) for aid, root, rel in
                      self.conn.execute('SELECT id,albumRoot,relativePath FROM Albums')}
            overrides = {int(iid): os.path.normcase(os.path.dirname(os.path.abspath(path)))
                         for iid, path in self.locations.items() if path}
            scope = 'albumId IN (SELECT value FROM json_each(?))'
            params.append(json.dumps([aid for aid, path in albums.items() if matches(path)]))
            if overrides:
                scope = '(' + scope + ' AND id NOT IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?)))'
                params.extend([json.dumps(list(overrides)), json.dumps([iid for iid, path in overrides.items() if matches(path)])])
            conditions.append(scope)
            if filters.get('groupFolders'):
                folders = sorted(set(albums.values()) | set(overrides.values()), key=lambda p: (p.casefold().split(os.sep), p))
                ranks = {path: rank for rank, path in enumerate(folders)}
                album_rank = {aid: ranks[path] for aid, path in albums.items()}
                moved_rank = {iid: ranks[path] for iid, path in overrides.items()}
                self.conn.create_function('folder_rank', 2, lambda album, iid: moved_rank.get(iid, album_rank[album]))
                group = 'folder_rank(albumId,id) ASC,'
        if filters.get('folderPath') is not None:
            folder = filters['folderPath'].rstrip('/')
            if filters.get('folderRecursive', True):
                conditions.append("(relativePath=? OR substr(relativePath,1,length(?)+1)=?||'/')")
                params.extend([folder or '/', folder, folder])
            else:
                conditions.append('relativePath=?'); params.append(folder or '/')
        if filters.get('search'):
            conditions.append('(name LIKE ? ESCAPE "\\" OR title LIKE ? ESCAPE "\\" OR caption LIKE ? ESCAPE "\\")')
            term = filters['search'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
            params += ['%' + term + '%'] * 3
        for key in ['color', 'pick', 'rating']:
            if filters.get(key) not in (None, ''):
                conditions.append(key + ('>=?' if key == 'rating' and filters.get('ratingAtLeast', True) else '=?'))
                params.append(int(filters[key]))
        for key, op in [('dateFrom', '>='), ('dateTo', '<=')]:
            if filters.get(key):
                conditions.append('substr(date,1,10)' + op + '?')
                params.append(filters[key])
        for key in ['camera', 'lens', 'format']:
            if filters.get(key):
                conditions.append('COALESCE(' + key + ",'') LIKE ?")
                params.append('%' + filters[key] + '%')
        if filters.get('orientation') == 'landscape':
            conditions.append('width>height')
        elif filters.get('orientation') == 'portrait':
            conditions.append('height>width')
        elif filters.get('orientation') == 'square':
            conditions.append('height=width')
        if filters.get('hasGps') in ['yes', 'no']:
            conditions.append('hasGps=' + ('1' if filters['hasGps'] == 'yes' else '0'))
        if filters.get('tag'):
            tag = filters['tag']
            descendants = filters.get('descendants', True)
            ids = [tid for tid, path in self.tags.items() if path == tag or (descendants and path.startswith(tag + '/'))]
            ids_sql = ','.join(str(int(tid)) for tid in ids) or '-1'
            suffix = " OR substr(j.value,1,length(?)+1)=?||'/'" if descendants else ''
            conditions.append(f'''((overlayTags IS NULL AND EXISTS(SELECT 1 FROM ImageTags t WHERE t.imageid=b.id AND t.tagid IN ({ids_sql})))
              OR (overlayTags IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(overlayTags) j WHERE j.value=?{suffix})))''')
            params.append(tag)
            if descendants:
                params.extend([tag, tag])
        if filters.get('untagged'):
            normal = ','.join(str(tid) for tid in self.tags) or '-1'
            conditions.append(f"((overlayTags IS NOT NULL AND json_array_length(overlayTags)=0) OR (overlayTags IS NULL AND NOT EXISTS(SELECT 1 FROM ImageTags t WHERE t.imageid=b.id AND t.tagid IN ({normal}))))")
        sorts = {'date': 'date', 'name': 'name COLLATE NOCASE', 'rating': 'rating', 'color': 'color', 'pick': 'pick', 'size': 'fileSize'}
        semantic = filters.get('semantic')
        if semantic is not None:
            hits = semantic['hits'] if semantic['catalog'] == self.key else []
            ranks = {int(hit['id']): -index for index, hit in enumerate(hits)}
            paths = {int(hit['id']): hit['path'] for hit in hits}
            self.conn.create_function('semantic_rank', 1, ranks.get)
            def same_photo(iid, name, root_id, relative):
                return self.path(dict(id=iid, name=name, rootId=root_id, relativePath=relative)) == paths.get(iid)
            self.conn.create_function('semantic_match', 4, same_photo)
            conditions.append('id IN (SELECT value FROM json_each(?)) AND semantic_match(id,name,rootId,relativePath)')
            params.append(json.dumps(list(ranks)))
            sorts['relevance'] = 'semantic_rank(id)'
        sort = sorts.get(filters.get('sort') or ('relevance' if semantic is not None else 'date'), 'date')
        direction = 'ASC' if filters.get('ascending') else 'DESC'
        where = ' WHERE ' + ' AND '.join(conditions) if conditions else ''
        limit = min(300, max(1, int(filters.get('limit', 120))))
        offset = max(0, int(filters.get('offset', 0)))
        # Page IDs first. Fetch comments, tags and detailed metadata only for the
        # returned photos, instead of fetching them while sorting all candidates.
        base = self.base_sql()
        query = 'SELECT id FROM (' + base + ') b' + where + f' ORDER BY {group}{sort} {direction},id {direction} LIMIT ? OFFSET ?'
        ids = [r[0] for r in self.conn.execute(query, [*params, limit + 1, offset])]
        page = ids[:limit]
        rows = self.conn.execute('SELECT * FROM (' + base + ') WHERE id IN (SELECT value FROM json_each(?))', (json.dumps(page),))
        by_id = {row['id']: row for row in rows}
        return {'photos': self.decorate([by_id[iid] for iid in page if iid in by_id]), 'hasMore': len(ids) > limit, 'offset': offset}

    def catalog(self):
        roots = []
        for root in self.roots:
            row = dict(root)
            resolved = self.root_path(root)
            row['path'] = str(resolved) if resolved else ''
            row['online'] = self.request.get('online', False) if self.local else bool(resolved and resolved.is_dir())
            row['suggestions'] = []
            roots.append(row)
        tag_counts, folder_counts = {}, {}
        visible = {r['id']: r for r in self.conn.execute("SELECT i.id,a.albumRoot AS rootId,a.relativePath FROM visible_images i JOIN Albums a ON a.id=i.album")}
        assigned = {}
        for row in self.conn.execute('SELECT imageid,tagid FROM ImageTags'):
            if row['imageid'] in visible and row['tagid'] in self.tags:
                assigned.setdefault(row['imageid'], set()).add(self.tags[row['tagid']])
        for iid, value in self.pending.items():
            if int(iid) in visible: assigned[int(iid)] = set(value['metadata']['tags'])
        for iid, tags in self.drafts.items():
            if iid in visible:
                assigned[iid] = set(tags)
        for tags in assigned.values():
            ancestors = {'/'.join(tag.split('/')[:depth]) for tag in tags for depth in range(1, len(tag.split('/')) + 1)}
            for tag in ancestors: tag_counts[tag] = tag_counts.get(tag, 0) + 1
        direct = {}
        for iid, row in visible.items():
            folder = self.photo_folder(row['rootId'], row['relativePath'], iid)
            if folder: direct[folder] = direct.get(folder, 0) + 1
        for folder, count in direct.items():
            while folder:
                folder_counts[folder] = folder_counts.get(folder, 0) + count
                parent = os.path.dirname(folder)
                if parent == folder: break
                folder = parent
        version = self.conn.execute("SELECT value FROM Settings WHERE keyword='DBVersion'").fetchone()
        return {'key': self.key, 'version': version[0] if version else 'unknown', 'roots': roots,
                'tags': sorted(tag_counts, key=str.casefold), 'tagCounts': tag_counts, 'folderCounts': folder_counts,
                'albums': [dict(r) for r in self.conn.execute('SELECT id,albumRoot AS rootId,relativePath AS path FROM Albums ORDER BY relativePath')],
                'count': len(visible),
                'pendingCount': len(self.pending), 'tagDrafts': self.drafts}

    def metadata(self, photo):
        return {key: photo.get(key, '') for key in ['tags', 'rating', 'color', 'pick', 'title', 'caption']}

    def sidecar(self, source):
        if self.settings.get('sidecarNaming') == 'stem':
            result = Path(source).with_suffix('.xmp')
            # A stem sidecar cannot distinguish image.jpg from image.raw in the same folder.
            siblings = [p for p in Path(source).parent.iterdir() if p.stem.casefold() == Path(source).stem.casefold() and p.suffix.lower() not in ['.xmp', '.json'] and p.is_file()]
            if len(siblings) > 1:
                raise ValueError('More than one image shares this filename stem. Use filename.ext.xmp sidecars to avoid changing the wrong image.')
            return result
        return Path(str(source) + '.xmp')

    def write(self, image_id, patch, batch):
        if not patch or not set(patch).issubset(EDITABLE):
            raise ValueError('Unsupported or empty metadata change.')
        for key, maximum in [('rating', 5), ('color', 9), ('pick', 3)]:
            if key in patch and (not isinstance(patch[key], int) or not 0 <= patch[key] <= maximum):
                raise ValueError('Invalid ' + key)
        validate_tags(patch)
        photo = self.photo(image_id)
        source = Path(self.path(photo, require=True))
        embedded = self.settings.get('writeMode', 'embedded') == 'embedded'
        if embedded and source.suffix.lower() not in ['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp']:
            raise UnsupportedEmbeddedFormat(f'{source.name} — embedded metadata is unavailable for {source.suffix.upper().lstrip(".")} files; no sidecar was created.')
        tool = exiftool_path(self.settings.get('exiftoolPath', ''))
        target = source if embedded else self.sidecar(source)
        if target.is_symlink():
            raise ValueError('Metadata writes through a sidecar symlink are not supported.')
        previous = self.pending.get(str(image_id))
        if previous and str(target) != previous['target']:
            raise ValueError('This photo has pending metadata in a different write destination. Undo that batch before changing destinations.')
        if previous and digest(target) != previous['hash']:
            raise ValueError('Metadata changed outside Coherence Photo. Resolve the pending change in settings before writing again.')
        before_hash = digest(target)
        self.journal.mkdir(parents=True, exist_ok=True)
        op_id = uuid.uuid4().hex
        backup = self.journal / (op_id + '.backup')
        if target.exists():
            shutil.copy2(target, backup)
        fd, stage_name = tempfile.mkstemp(dir=target.parent, prefix='.photo-workspace-', suffix=target.suffix)
        os.close(fd)
        stage = Path(stage_name)
        try:
            if target.exists():
                shutil.copy2(target, stage)
            else:
                stage.unlink()
                # Seed the new XMP from the image before overlaying catalog fields.
                exif(tool, ['-TagsFromFile', str(source), '-all:all', '-XMP-xmp:CreatorTool=Coherence Photo', '-o', str(stage), str(source)])
            metadata = self.metadata(photo)
            disk = json.loads(exif(tool, ['-j', '-struct', '-XMP-digiKam:TagsList', '-XMP-lr:HierarchicalSubject', '-XMP-dc:Subject',
                                        '-XMP-xmp:Rating', '-XMP-digiKam:ColorLabel', '-XMP-digiKam:PickLabel',
                                        '-XMP-dc:Title', '-XMP-dc:Description', str(stage)]))[0]
            # Include external tags on the first write; later operations use our acknowledged state.
            if not previous:
                extra = listify(disk.get('TagsList')) + [t.replace('|', '/') for t in listify(disk.get('HierarchicalSubject'))]
                flat = listify(disk.get('Subject'))
                leaves = {t.split('/')[-1] for t in [*metadata['tags'], *extra]}
                extra += [t for t in flat if t not in leaves]
                metadata['tags'] = sorted(set(metadata['tags']) | set(extra))
                if target.exists():
                    for key, disk_key in [('rating', 'Rating'), ('color', 'ColorLabel'), ('pick', 'PickLabel'), ('title', 'Title'), ('caption', 'Description')]:
                        if disk_key in disk:
                            metadata[key] = disk[disk_key] if key in ['title', 'caption'] else int(disk[disk_key])
            metadata['tags'] = apply_tags(metadata['tags'], patch)
            for key in ['rating', 'color', 'pick', 'title', 'caption']:
                if key in patch:
                    metadata[key] = patch[key]
            args = ['-overwrite_original']
            if 'addTags' in patch or 'removeTags' in patch or not target.exists():
                args += ['-XMP-digiKam:TagsList=', '-XMP-lr:HierarchicalSubject=', '-XMP-dc:Subject=']
                for tag in metadata['tags']:
                    args += ['-XMP-digiKam:TagsList+=' + tag, '-XMP-lr:HierarchicalSubject+=' + tag.replace('/', '|')]
                for tag in sorted({t.split('/')[-1] for t in metadata['tags']}):
                    args.append('-XMP-dc:Subject+=' + tag)
            # A new sidecar must contain baseline catalog fields because applications may prefer it over embedded metadata.
            fields = {'rating': ['XMP-xmp:Rating', 'XMP-acdsee:Rating'], 'color': ['XMP-digiKam:ColorLabel'], 'pick': ['XMP-digiKam:PickLabel'], 'title': ['XMP-dc:Title-x-default'], 'caption': ['XMP-dc:Description-x-default']}
            for key, names in fields.items():
                if key in patch or not target.exists():
                    args += ['-' + name + '=' + str(metadata[key]) for name in names]
            args.append(str(stage))
            exif(tool, args)
            after_hash = digest(stage)
            record = {'id': op_id, 'batch': batch, 'imageId': int(image_id), 'target': str(target), 'source': str(source), 'beforeHash': before_hash, 'afterHash': after_hash, 'backup': str(backup) if before_hash else None,
                      'beforePending': previous, 'metadata': metadata, 'status': 'prepared', 'created': time.time()}
            record_path = self.journal / (op_id + '.json')
            atomic_json(record_path, record)
            if digest(target) != before_hash:
                record['status'] = 'conflict'
                atomic_json(record_path, record)
                raise ValueError('The file changed during this operation; no metadata was replaced.')
            os.replace(stage, target)
            record['status'] = 'committed'
            atomic_json(record_path, record)
            self.pending[str(image_id)] = {'metadata': metadata, 'target': str(target), 'hash': after_hash, 'operation': op_id}
            atomic_json(self.state_path, self.pending)
            return {'id': image_id, 'metadata': metadata, 'operation': op_id, 'status': 'Metadata saved to file'}
        finally:
            if stage.exists():
                stage.unlink()

    def related_files(self, photo):
        source = Path(self.path(photo, require=True))
        result = [source]
        full = Path(str(source) + '.xmp')
        if full.is_file(): result.append(full)
        stem = source.with_suffix('.xmp')
        if stem.is_file() and stem != full:
            siblings = [p for p in source.parent.iterdir() if p.stem == source.stem and p.suffix.lower() in PHOTO_EXTENSIONS]
            if len(siblings) != 1: raise ValueError('A shared sidecar makes this file operation ambiguous. Resolve the shared sidecar first.')
            result.append(stem)
        return result

    def relocate_state(self, iid, pairs):
        mapping = {str(a): str(b) for a, b in pairs}
        def rewrite(value):
            if isinstance(value, dict): return {key: mapping.get(item, item) if key in ['source', 'target'] and isinstance(item, str) else rewrite(item) for key, item in value.items()}
            if isinstance(value, list): return [rewrite(item) for item in value]
            return value
        for record_path in journal_paths(self.journal):
            record = json.loads(record_path.read_text('utf-8'))
            if record.get('imageId') == iid: atomic_json(record_path, rewrite(record))
        self.pending = rewrite(self.pending)
        atomic_json(self.state_path, self.pending)
        self.locations[str(iid)] = str(pairs[0][1])
        atomic_json(self.locations_path, self.locations)
        root = self.root_path(self.roots[0]); source, destination = pairs[0]
        with closing(sqlite3.connect(self.db, timeout=30)) as index, index:
            album = '/' + destination.parent.relative_to(root).as_posix().removeprefix('.')
            index.execute('INSERT OR IGNORE INTO Albums(albumRoot,relativePath) VALUES (1,?)', (album,))
            aid = index.execute('SELECT id FROM Albums WHERE relativePath=?', (album,)).fetchone()[0]
            index.execute('UPDATE Images SET album=?,name=? WHERE id=?', (aid, destination.name, iid))
            index.execute('UPDATE FolderFiles SET path=? WHERE imageid=?', (destination.relative_to(root).as_posix(), iid))

    def file_operation(self, iid, operation, destination):
        photo = self.photo(iid)
        files = self.related_files(photo)
        source = files[0]
        target = Path(destination).expanduser().resolve()
        roots = [self.root_path(root) for root in self.roots]
        if not any(root and target.is_relative_to(root) for root in roots):
            raise ValueError('Choose a destination inside the selected photo folder.')
        if not target.parent.is_dir(): raise ValueError('The destination folder does not exist.')
        if target.suffix.lower() != source.suffix.lower(): raise ValueError('Keep the original file extension when renaming a photo.')
        pairs = [(source, target)] + [(path, Path(str(target) + '.xmp') if path.name == source.name + '.xmp' else target.with_suffix('.xmp')) for path in files[1:]]
        if any(dest.exists() for _, dest in pairs): raise ValueError('A file already exists at that destination. Choose another name.')
        if operation == 'move':
            collision = self.conn.execute('SELECT imageid FROM FolderFiles WHERE path=?', (target.relative_to(roots[0]).as_posix(),)).fetchone()
            if collision and collision[0] != iid: raise ValueError('This filename belongs to another indexed photo. Choose a different name.')
        previous = self.pending.get(str(iid))
        if previous and digest(previous['target']) != previous['hash']: raise ValueError('Metadata changed externally. Refresh and resolve that change before moving this photo.')
        hashes = {str(src): digest(src) for src, _ in pairs}
        directory = self.data / 'file-operations'; directory.mkdir(parents=True, exist_ok=True)
        record_path = directory / (uuid.uuid4().hex + '.json')
        record = {'id': iid, 'operation': operation, 'pairs': [[str(a), str(b)] for a,b in pairs], 'hashes': hashes, 'status': 'prepared'}
        atomic_json(record_path, record)
        created = []
        try:
            for src, dest in pairs:
                with open(src, 'rb') as incoming, open(dest, 'xb') as outgoing:
                    shutil.copyfileobj(incoming, outgoing, 1024 * 1024)
                created.append(dest); shutil.copystat(src, dest)
                if digest(src) != hashes[str(src)] or digest(dest) != hashes[str(src)]: raise ValueError('File changed during copying; the operation was cancelled.')
            if operation == 'move':
                for src, _ in pairs: src.unlink()
                self.relocate_state(iid, pairs)
            record['status'] = 'committed'; atomic_json(record_path, record)
            return {'path': str(target)}
        except Exception:
            # Keep destination copies if a source has already moved; recovery completes the references.
            if all(src.exists() for src, _ in pairs):
                for dest in created:
                    if dest.exists(): dest.unlink()
                record['status'] = 'aborted'; atomic_json(record_path, record)
            raise

    def prepare_folder_rename(self, source, target):
        self.finish_folder_rename()
        root = self.root_path(self.roots[0])
        source, target = Path(source), Path(target)
        source, target = source.parent.resolve() / source.name, target.parent.resolve() / target.name
        if (not source.is_dir() or source.is_symlink() or source.resolve() == root or
                not source.resolve().is_relative_to(root) or source.parent != target.parent):
            raise ValueError('Choose a folder inside the photo collection.')
        if target.exists() and not source.samefile(target):
            raise ValueError('A folder or file already uses that name.')
        # Avoid joining two unrelated photo histories when a former path is reused.
        prefix = target.relative_to(root).as_posix() + '/'
        if self.conn.execute('SELECT 1 FROM FolderFiles WHERE substr(path,1,?)=? LIMIT 1', (len(prefix), prefix)).fetchone():
            raise ValueError('This folder name already has indexed photos. Choose another name.')
        atomic_json(self.data / 'folder-rename.json', {'source': str(source), 'target': str(target)})

    def finish_folder_rename(self):
        marker = self.data / 'folder-rename.json'
        if not marker.exists(): return
        operation = json.loads(marker.read_text('utf-8'))
        old, new = Path(operation['source']), Path(operation['target'])
        # Obsidian performs the actual rename. Compare exact directory entries for case-only renames.
        names = {entry.name for entry in new.parent.iterdir()}
        if old.name in names and new.name not in names:
            marker.unlink()
            return
        if old.name in names or new.name not in names or not new.is_dir():
            raise ValueError('Cannot reconcile the renamed folder. Check both folder names and scan again.')
        root = self.root_path(self.roots[0])
        old_rel, new_rel = old.relative_to(root).as_posix(), new.relative_to(root).as_posix()
        with closing(sqlite3.connect(self.db, timeout=30)) as db, db:
            src, dst = '/' + old_rel, '/' + new_rel
            for aid, path in db.execute('SELECT id,relativePath FROM Albums WHERE relativePath=? OR substr(relativePath,1,?)=?',
                                        (src, len(src)+1, src+'/')).fetchall():
                target = dst + path[len(src):]
                existing = db.execute('SELECT id FROM Albums WHERE relativePath=?', (target,)).fetchone()
                if existing:
                    db.execute('UPDATE Images SET album=? WHERE album=?', (existing[0], aid))
                    db.execute('DELETE FROM Albums WHERE id=?', (aid,))
                else:
                    db.execute('UPDATE Albums SET relativePath=? WHERE id=?', (target, aid))
            db.execute('UPDATE FolderFiles SET path=? || substr(path,?) WHERE substr(path,1,?)=?',
                       (new_rel, len(old_rel)+1, len(old_rel)+1, old_rel+'/'))

        def relocated(value):
            if isinstance(value, str) and Path(value).is_relative_to(old):
                return str(new / Path(value).relative_to(old))
            return value

        def rewrite(record):
            for key in ['source', 'target']:
                if key in record: record[key] = relocated(record[key])
            if record.get('beforePending'): rewrite(record['beforePending'])

        for path in journal_paths(self.journal):
            record = json.loads(path.read_text('utf-8'))
            if any(relocated(record.get(k)) != record.get(k) for k in ('source', 'target')):
                rewrite(record)
                atomic_json(path, record)
        for state in self.pending.values(): rewrite(state)
        atomic_json(self.state_path, self.pending)
        for path in (self.locations_path, self.trash_paths):
            if path.exists():
                values = json.loads(path.read_text('utf-8'))
                atomic_json(path, {iid: relocated(value) for iid, value in values.items()})
        analysis = self.data / 'analysis-v1.sqlite'
        if analysis.exists():
            with closing(sqlite3.connect(analysis, timeout=30)) as db, db:
                db.execute('UPDATE items SET path=? || substr(path,?) WHERE substr(path,1,?)=?',
                           (str(new), len(str(old))+1, len(str(old))+1, str(old)+os.sep))
        marker.unlink()

    def recover_file_operations(self):
        self.finish_folder_rename()
        for path in journal_paths(self.data / 'file-operations'):
            record = json.loads(path.read_text('utf-8'))
            if record['status'] != 'prepared' or record['operation'] != 'move': continue
            pairs = [(Path(a), Path(b)) for a,b in record['pairs']]
            if all(digest(b) == record['hashes'][str(a)] and (not a.exists() or digest(a) == record['hashes'][str(a)]) for a,b in pairs):
                for source, _ in pairs:
                    if source.exists(): source.unlink()
                self.relocate_state(record['id'], pairs)
                record['status'] = 'committed'; atomic_json(path, record)

    def recover(self):
        if not self.journal.exists():
            return
        records = []
        for path in journal_paths(self.journal):
            record = json.loads(path.read_text('utf-8'))
            if record['status'] == 'undo-prepared':
                current = digest(record['target'])
                record['status'] = 'undone' if current == record['beforeHash'] else ('committed' if current == record['afterHash'] else 'conflict')
                atomic_json(path, record)
            elif record['status'] == 'prepared':
                current = digest(record['target'])
                record['status'] = 'committed' if current == record['afterHash'] else ('aborted' if current == record['beforeHash'] else 'conflict')
                atomic_json(path, record)
            records.append(record)
        # Rebuild state from ordered journal, including operations committed before a crash.
        # A migrated library can retain the last saved state even if the old
        # drive's complete undo history has not yet been imported.
        baseline = self.data / 'migration-baseline.json'
        pending = json.loads(baseline.read_text('utf-8')) if baseline.exists() else {}
        for record in sorted(records, key=lambda r: r['created']):
            if record['status'] == 'committed':
                pending[str(record['imageId'])] = {'metadata': record['metadata'], 'target': record['target'], 'hash': record['afterHash'], 'operation': record['id']}
            elif record['status'] == 'released':
                pending.pop(str(record['imageId']), None)
        self.pending = pending
        atomic_json(self.state_path, pending)

    def copy_rendered_metadata(self, photo, source, target, width, height):
        tool = exiftool_path(self.settings.get('exiftoolPath', ''))
        args = ['-overwrite_original', '-TagsFromFile', source, '-all:all']
        sidecar = self.sidecar(source)
        if sidecar.is_file() and self.settings.get('writeMode') != 'embedded':
            args += ['-TagsFromFile', str(sidecar), '-all:all']
        args += ['-XMP-digiKam:TagsList=', '-XMP-lr:HierarchicalSubject=', '-XMP-dc:Subject=']
        for tag in photo['tags']:
            args += ['-XMP-digiKam:TagsList+=' + tag, '-XMP-lr:HierarchicalSubject+=' + tag.replace('/', '|')]
        for tag in sorted({t.split('/')[-1] for t in photo['tags']}):
            args += ['-XMP-dc:Subject+=' + tag]
        args += [f'-XMP-xmp:Rating={photo["rating"]}', f'-XMP-digiKam:ColorLabel={photo["color"]}', f'-XMP-digiKam:PickLabel={photo["pick"]}',
                 '-XMP-dc:Title-x-default=' + photo['title'], '-XMP-dc:Description-x-default=' + photo['caption'],
                 '-Orientation#=1', '-XMP-tiff:Orientation#=1', '-ColorSpace#=1', '-ICC_Profile=',
                 '-ExifImageWidth=' + str(int(width)), '-ExifImageHeight=' + str(int(height)),
                 '-XMP-tiff:ImageWidth=' + str(int(width)), '-XMP-tiff:ImageHeight=' + str(int(height)),
                 '-XMP-digiKam:ImageUniqueID=', '-XMP-digiKam:ImageHistory=', '-XMP-xmpMM:DocumentID=',
                 '-XMP-mwg-rs:RegionInfo=', '-XMP-MP:RegionInfo=', '-ThumbnailImage=', '-PreviewImage=', str(target)]
        exif(tool, args)

    def update_pixel_index(self, image_id, target):
        tool = exiftool_path(self.settings.get('exiftoolPath', ''))
        info = json.loads(exif(tool, ['-j', '-ImageWidth', '-ImageHeight', '-FileType', str(target)]))[0]
        with closing(sqlite3.connect(self.db, timeout=10)) as writer:
            writer.execute('UPDATE Images SET fileSize=? WHERE id=?', (Path(target).stat().st_size, image_id))
            writer.execute('UPDATE ImageInformation SET width=?,height=?,format=? WHERE imageid=?', (info.get('ImageWidth', 0), info.get('ImageHeight', 0), info.get('FileType', ''), image_id))
            writer.commit()

    def save_pixels(self, request):
        photo = self.photo(int(request['id']))
        target = Path(self.path(photo, require=True))
        formats = {'.jpg': 'JPEG', '.jpeg': 'JPEG', '.png': 'PNG', '.webp': 'WEBP'}
        if target.suffix.lower() not in formats:
            raise ValueError('Save supports JPEG, PNG, and WebP originals. Export other formats to PNG or JPG.')
        if self.settings.get('writeMode') == 'sidecar' and self.sidecar(target).exists():
            raise ValueError('This image has an active sidecar. Export a copy instead to avoid conflicting geometry metadata.')
        expected = request['expectedHash']
        if not expected or digest(target) != expected:
            raise ValueError('The original changed while rendering. No file was replaced; reopen it and try again.')
        previous = self.pending.get(str(photo['id']))
        if previous and (previous['target'] != str(target) or previous['hash'] != expected):
            raise ValueError('Resolve the pending metadata conflict before saving image edits.')
        self.journal.mkdir(parents=True, exist_ok=True)
        op_id = uuid.uuid4().hex
        backup = self.journal / (op_id + '.backup')
        shutil.copy2(target, backup)
        if digest(backup) != expected:
            raise ValueError('The original changed during backup; no file was replaced.')
        fd, name = tempfile.mkstemp(dir=target.parent, prefix='.photo-edit-', suffix=target.suffix)
        stage = Path(name)
        try:
            with os.fdopen(fd, 'wb') as output:
                output.write(base64.b64decode(request['data'], validate=True))
                output.flush(); os.fsync(output.fileno())
            tool = exiftool_path(self.settings.get('exiftoolPath', ''))
            info = json.loads(exif(tool, ['-j', '-FileType', '-ImageWidth', '-ImageHeight', str(stage)]))[0]
            if info.get('FileType') != formats[target.suffix.lower()] or info.get('ImageWidth') != request['width'] or info.get('ImageHeight') != request['height']:
                raise ValueError('Rendered image format or dimensions do not match the original format. No file was replaced.')
            self.copy_rendered_metadata(photo, str(target), stage, request['width'], request['height'])
            os.chmod(stage, target.stat().st_mode)
            record = {'id': op_id, 'kind': 'pixels', 'batch': request['batch'], 'imageId': photo['id'],
                      'target': str(target), 'source': str(target), 'beforeHash': expected, 'afterHash': digest(stage),
                      'backup': str(backup), 'beforePending': previous, 'metadata': self.metadata(photo),
                      'recipe': request['recipe'], 'status': 'prepared', 'created': time.time()}
            record_path = self.journal / (op_id + '.json')
            atomic_json(record_path, record)
            if digest(target) != expected:
                record['status'] = 'conflict'; atomic_json(record_path, record)
                raise ValueError('The original changed before saving. No file was replaced.')
            os.replace(stage, target)
            record['status'] = 'committed'; atomic_json(record_path, record)
            self.recover()
            # A scan repairs the rebuildable index if its update is interrupted.
            try: self.update_pixel_index(photo['id'], target)
            except (OSError, sqlite3.Error, ValueError): pass
            return {'operation': op_id, 'id': photo['id']}
        finally:
            if stage.exists(): stage.unlink()

    def undo(self, pixels=False, image_id=None):
        records = [json.loads(p.read_text('utf-8')) for p in journal_paths(self.journal)]
        active = [r for r in records if r['status'] == 'committed' and ((r.get('kind') == 'pixels') if pixels else (r.get('kind') != 'pixels')) and (image_id is None or r['imageId'] == image_id)]
        if not active:
            return {'restored': 0, 'ids': [], 'errors': []}
        batch = max(active, key=lambda r: r['created'])['batch']
        restored, errors, ids = 0, [], []
        for record in sorted([r for r in active if r['batch'] == batch], key=lambda r: r['created'], reverse=True):
            target = Path(record['target'])
            if digest(target) != record['afterHash']:
                errors.append({'id': record['imageId'], 'error': 'File changed externally; undo left it untouched.'})
                continue
            if record['backup'] and digest(record['backup']) != record['beforeHash']:
                errors.append({'id': record['imageId'], 'error': 'Undo backup is missing or changed; original left untouched.'})
                continue
            record['status'] = 'undo-prepared'
            atomic_json(self.journal / (record['id'] + '.json'), record)
            if record['backup']:
                fd, name = tempfile.mkstemp(dir=target.parent, prefix='.photo-undo-', suffix=target.suffix)
                os.close(fd)
                shutil.copy2(record['backup'], name)
                os.replace(name, target)
            else:
                target.unlink()
            record['status'] = 'undone'
            atomic_json(self.journal / (record['id'] + '.json'), record)
            restored += 1
            ids.append(record['imageId'])
            if record.get('kind') == 'pixels':
                try: self.update_pixel_index(record['imageId'], target)
                except (OSError, sqlite3.Error, ValueError): pass
        self.recover()
        return {'restored': restored, 'ids': ids, 'errors': errors}


def dispatch(request):
    action = request.get('action')
    if action == 'probe':
        root = Path(request['settings']['photoFolder']).expanduser().absolute()
        found = volume_id(root) if root.is_dir() else ''
        expected = request['settings'].get('volumeIds', {}).get(str(root))
        return {'online': root.is_dir() and (not expected or expected == found), 'volume': found}
    if action.startswith('advanced-'):
        return advanced_request(request)
    if action == 'diagnostics':
        result = {'python': sys.version.split()[0], 'sqlite': sqlite3.sqlite_version}
        try:
            tool = exiftool_path(request.get('settings', {}).get('exiftoolPath', ''))
            result.update(exiftool=tool, exiftoolVersion=exif(tool, ['-ver']).strip())
        except ValueError as error:
            result['exiftoolError'] = str(error)
        return result
    prepared = folder_request(request)
    if action == 'scan':
        recovery = Catalog(prepared)
        try: recovery.recover_file_operations()
        finally: recovery.conn.close()
        request = prepared if prepared.get('scanReport') is not None else folder_request(request, scan=True)
    else:
        request = prepared
    cat = Catalog(request)
    try:
        if request.get('catalog') is not None and request['catalog'] != cat.key:
            raise ValueError('Collection changed. Reopen the photo library.')
        if action == 'queue-tags':
            if not cat.settings.get('writesEnabled') or not cat.settings.get('deferTags'):
                raise ValueError('Enable metadata writing and batch tagging first.')
            return cat.queue_tags(request['ids'], request['patch'], request.get('tagChange'))
        if action == 'discard-tags':
            cat.remove_drafts(request['ids'])
            return {}
        if action in ['catalog', 'scan']:
            result = cat.catalog()
            if request.get('scanReport') is not None: result['scanReport'] = request['scanReport']
            return result
        if action == 'query':
            return cat.query(request.get('filters', {}), request.get('excludeIds'))
        if action == 'photo':
            return cat.photo(request['id'])
        if action == 'recover':
            cat.recover_file_operations()
            cat.recover()
            return {'pendingCount': len(cat.pending)}
        if action == 'rename-external':
            cat.prepare_folder_rename(request['source'], request['target'])
            os.rename(request['source'], request['target'])
            cat.finish_folder_rename()
            return {}
        if action == 'prepare-folder-rename':
            cat.prepare_folder_rename(request['source'], request['target'])
            return {}
        if action == 'finish-folder-rename':
            cat.finish_folder_rename()
            return {}
        if action == 'file-operation':
            operation = request['operation']
            if operation not in ['copy', 'move']: raise ValueError('Invalid file action')
            return cat.file_operation(int(request['id']), operation, request['destination'])
        if action == 'file-paths':
            return [str(p) for p in cat.related_files(cat.photo(request['id']))]
        if action == 'trash-plan':
            files, errors = [], []
            for iid in request['ids']:
                try:
                    paths = cat.related_files(cat.photo(iid))
                    files.append({'id': iid, 'paths': [str(p) for p in paths]})
                except (ValueError, OSError) as error:
                    errors.append(f'Photo {iid}: {error}')
            return {'files': files, 'errors': errors}
        if action in ('file-deleted', 'trash-record'):
            entries = request['files'] if action == 'trash-record' else [{'id': request['id']}]
            trashed = json.loads(cat.trash_paths.read_text('utf-8')) if cat.trash_paths.exists() else {}
            errors = []
            for entry in entries:
                iid = int(entry['id'])
                try:
                    path = cat.path(cat.photo(iid))
                    if entry.get('path', path) != path or Path(path).exists():
                        raise ValueError('The photo location changed. Refresh the catalog.')
                    trashed[str(iid)] = path
                    cat.locations[str(iid)] = None
                except (ValueError, OSError) as error:
                    if action == 'file-deleted': raise
                    errors.append(f'Photo {iid}: {error}')
            cat.remove_drafts([int(entry['id']) for entry in entries if cat.locations.get(str(entry['id']), '') is None])
            atomic_json(cat.trash_paths, trashed)
            atomic_json(cat.locations_path, cat.locations)
            return {'errors': errors} if action == 'trash-record' else {'removed': iid}
        if action == 'tag-ids':
            tags = request.get('tags', [request.get('tag')])
            if not isinstance(tags, list) or not tags or any(not isinstance(tag, str) or not tag for tag in tags):
                raise ValueError('Choose valid tags')
            descendants = request.get('descendants', True)
            def matches(value): return any(value == tag or (descendants and value.startswith(tag + '/')) for tag in tags)
            tag_ids = [str(int(tid)) for tid, path in cat.tags.items() if matches(path)]
            ids = {row[0] for row in cat.conn.execute("SELECT DISTINCT i.id FROM visible_images i JOIN Albums a ON a.id=i.album JOIN ImageTags t ON t.imageid=i.id LEFT JOIN overlay o ON o.imageid=i.id WHERE i.status=1 AND i.category=1 AND o.imageid IS NULL AND t.tagid IN (" + (','.join(tag_ids) or '-1') + ')')}
            for iid, tags_json in cat.conn.execute('SELECT imageid,tags FROM overlay JOIN visible_images ON id=imageid'):
                if any(matches(tag) for tag in json.loads(tags_json)):
                    ids.add(iid)
            return sorted(iid for iid in ids if cat.locations.get(str(iid), '') is not None)
        if action == 'write':
            if not cat.settings.get('writesEnabled'):
                raise ValueError('Enable metadata writing in Coherence Photo settings first.')
            successes, errors = [], []
            committed = []
            for image_id in request.get('ids', []):
                try:
                    patch = request['patch']
                    change = request.get('tagChange')
                    if change:
                        patch = tag_change_patch(cat.photo(int(image_id))['tags'], change)
                        if not patch:
                            continue
                    if request.get('applyDrafts'):
                        row = cat.conn.execute('SELECT patch FROM TagDrafts WHERE imageid=?', (image_id,)).fetchone()
                        if not row:
                            continue
                        patch = json.loads(row[0])
                    successes.append(cat.write(int(image_id), patch, request['batch']))
                    if request.get('applyDrafts'):
                        committed.append((image_id, row[0]))
                except UnsupportedEmbeddedFormat as error:
                    errors.append({'id': image_id, 'error': str(error), 'skipped': True})
                except Exception as error:
                    errors.append({'id': image_id, 'error': str(error)})
            if committed:
                # A newer draft for the same photo must survive this batch.
                with closing(sqlite3.connect(cat.db, timeout=30)) as db, db:
                    db.executemany('DELETE FROM TagDrafts WHERE imageid=? AND patch=?', committed)
            return {'successes': successes, 'errors': errors}
        if action == 'save-pixels':
            return cat.save_pixels(request)
        if action == 'undo-pixels':
            return cat.undo(pixels=True, image_id=request.get('id'))
        if action == 'pixel-state':
            records = [json.loads(p.read_text('utf-8')) for p in journal_paths(cat.journal)]
            latest = {}
            for record in sorted(records, key=lambda r: r['created']):
                if record.get('kind') == 'pixels' and record['status'] == 'committed':
                    latest[str(record['imageId'])] = {'operation': record['id'], 'recipe': record['recipe']}
            return latest
        if action == 'undo':
            return cat.undo()
        if action == 'release':
            # Explicitly discard local overlays; does not write image or catalog metadata.
            ids = {int(i) for i in request.get('ids', [])}
            for path in journal_paths(cat.journal):
                record = json.loads(path.read_text('utf-8'))
                if record['imageId'] in ids and record['status'] == 'committed':
                    record['status'] = 'released'
                    atomic_json(path, record)
            cat.recover()
            return {'pendingCount': len(cat.pending)}
        if action == 'pending':
            return [{'id': int(key), **value} for key, value in cat.pending.items()]
        if action == 'export-metadata':
            photo = cat.photo(request['id'])
            source = cat.path(photo, require=True)
            target = Path(request['outputPath']).resolve()
            export_root = Path(request['exportRoot']).resolve()
            if not target.is_file() or target.suffix.lower() not in ['.png', '.jpg', '.jpeg', '.webp'] or not target.is_relative_to(export_root) or target == Path(source):
                raise ValueError('Export metadata requires a newly rendered JPEG, PNG, or WebP inside the configured export folder.')
            cat.copy_rendered_metadata(photo, source, target, request['width'], request['height'])
            return {'saved': True}
        if action == 'preview':
            photo = cat.photo(request['id'])
            source = cat.path(photo, require=True)
            tool = exiftool_path(cat.settings.get('exiftoolPath', ''))
            for tag in ['PreviewImage', 'JpgFromRaw', 'ThumbnailImage']:
                data = exif(tool, ['-b', '-' + tag, source], binary=True)
                if data.startswith(b'\xff\xd8'):
                    return {'data': base64.b64encode(data).decode(), 'mime': 'image/jpeg', 'embeddedPreview': True}
            raise ValueError('No usable embedded JPEG preview is available for this image.')
        raise ValueError('Unknown bridge action.')
    finally:
        cat.conn.close()


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        print(json.dumps({'ok': True, 'result': dispatch(request)}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'ok': False, 'error': str(error)}, ensure_ascii=False))
