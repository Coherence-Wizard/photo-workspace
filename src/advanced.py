"""Optional local analysis. Embedded beside the standard-library catalog helper at build time."""
import io
import struct
import urllib.request

ADV_PACKAGES = {'duplicates': ['Pillow>=11,<14', 'opencv-python-headless>=4.10,<5'], 'people': ['Pillow>=11,<14', 'opencv-python-headless>=4.10,<5'],
                'semantic': ['Pillow>=11,<14', 'onnxruntime>=1.20,<2', 'tokenizers>=0.21,<1']}
ADV_MODELS = {
    'people': [
        ('opencv/face_detection_yunet', '3cc26e7f1014a5ee5d74a42acee58bafc9d0a310', 'face_detection_yunet_2023mar.onnx', '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'),
        ('opencv/face_recognition_sface', '3d7082438a6e4551e840c9b2bb60b71e8da4b524', 'face_recognition_sface_2021dec.onnx', '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79')],
    'semantic': [('Xenova/clip-vit-base-patch32', '6b7c523703ae26e39be4b03774966f8571c7f523', path, checksum) for path, checksum in [
        ('onnx/vision_model_quantized.onnx', '583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299'),
        ('onnx/text_model_quantized.onnx', '73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a'),
        ('tokenizer.json', 'bc1f77d20440541dd073ebae6f6c401087c7d34e')]]}


def install_advanced(root, feature):
    runtime = root / 'venv'
    executable = runtime / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    if not executable.exists():
        # Use a version with widely available binary wheels, independently of the catalog interpreter.
        candidates = [shutil.which('python3.' + str(n)) for n in (12, 13, 11)]
        candidates += [str(p) for n in (12,13,11) for p in (Path.home()/'.local/share/uv/python').glob(f'cpython-3.{n}*/bin/python3')]
        if os.name == 'nt' and shutil.which('py'):
            import subprocess as sp
            for n in (12,13,11):
                proc = sp.run(['py',f'-3.{n}','-c','import sys;print(sys.executable)'],capture_output=True,text=True)
                if not proc.returncode: candidates.append(proc.stdout.strip())
        interpreter = next((p for p in candidates if p and Path(p).is_file()), sys.executable)
        subprocess.run([interpreter,'-m','venv','--copies',str(runtime)],check=True,stdout=sys.stderr)
    subprocess.run([str(executable), '-m', 'pip', 'install', '--only-binary=:all:', *ADV_PACKAGES[feature]], stdout=sys.stderr, check=True)
    for repo, revision, path, checksum in ADV_MODELS.get(feature, []):
        target = root / Path(path).name
        def matches(file):
            if len(checksum) == 64: return digest(file) == checksum
            data = file.read_bytes()
            return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest() == checksum
        if target.exists() and matches(target): continue
        temp = target.with_suffix('.partial')
        with urllib.request.urlopen(f'https://huggingface.co/{repo}/resolve/{revision}/{path}', timeout=90) as response, open(temp, 'wb') as out:
            shutil.copyfileobj(response, out)
        if not matches(temp): raise ValueError('Model download verification failed. Retry setup.')
        os.replace(temp, target)
    atomic_json(root / (feature + '.ready'), True)
    return True


def oriented_image(path, exact=False):
    from PIL import Image, ImageOps, ImageCms
    with Image.open(path) as raw:
        if getattr(raw, 'n_frames', 1) != 1 or raw.mode.startswith(('I', 'F')):
            raise ValueError('Animated, multipage or high-depth image')
        if exact:
            # Pillow can silently reduce precision in multichannel 16-bit images.
            if raw.format == 'PNG':
                with open(path, 'rb') as stream:
                    if stream.read(25)[24] > 8: raise ValueError('High-depth PNG')
            elif raw.format == 'TIFF':
                bits = raw.tag_v2.get(258, 8)
                if max(bits if isinstance(bits, (tuple, list)) else [bits]) > 8:
                    raise ValueError('High-depth TIFF')
            elif raw.format not in ('JPEG','WEBP','GIF','BMP'):
                raise ValueError('Unsupported exact comparison format')
            if raw.mode not in ('1','L','LA','P','RGB','RGBA'): raise ValueError('Unsupported exact comparison color mode')
        img = ImageOps.exif_transpose(raw)
        rgba = img.convert('RGBA')
        if exact:
            rgba.info['icc_profile'] = img.info.get('icc_profile', b'')
            return rgba
        if img.info.get('icc_profile'):
            try:
                profile = ImageCms.ImageCmsProfile(io.BytesIO(img.info['icc_profile']))
                mode = img.mode if img.mode in ('CMYK', 'LAB') else 'RGB'
                if profile.profile.xcolor_space.strip() == 'GRAY' and img.mode in ('1', 'L', 'LA'):
                    mode = 'L'
                rgb = ImageCms.profileToProfile(img.convert(mode), profile, ImageCms.createProfile('sRGB'), outputMode='RGB')
            except (ImageCms.PyCMSError, OSError, ValueError):
                # Embedded profiles may be damaged or describe a different pixel format.
                return rgba
            rgb.putalpha(rgba.getchannel('A'))
            return rgb
        return rgba


def pixel_digest(img):
    h = hashlib.sha256(struct.pack('>II', *img.size))
    h.update(hashlib.sha256(img.info.get('icc_profile', b'')).digest())
    for y in range(0, img.height, 128):
        h.update(img.crop((0, y, img.width, min(img.height, y + 128))).tobytes())
    return h.hexdigest()


def visual_signature(image):
    """Small luminance sample for whole-frame edits, local features for overlapping crops."""
    import cv2
    import numpy as np
    from PIL import Image
    width, height = image.size
    image.thumbnail((800, 800), Image.Resampling.LANCZOS)
    gray = np.asarray(image.convert('L'))
    thumb = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA)
    detector = cv2.ORB_create(nfeatures=400, edgeThreshold=12, fastThreshold=10)
    points, descriptors = detector.detectAndCompute(gray, None) if min(gray.shape) >= 32 else ([], None)
    keys = set()
    coarse = cv2.resize(thumb, (9, 8), interpolation=cv2.INTER_AREA)
    for band, word in enumerate(np.packbits(coarse[:, 1:] > coarse[:, :-1]).reshape(4, 2)):
        keys.add((band << 20) + int.from_bytes(word.tobytes(), 'big'))
    if points:
        order = sorted(range(len(points)), key=lambda i: -points[i].response)
        descriptors = descriptors[order]
        xy = np.asarray([points[i].pt for i in order], dtype='<f4') / np.array(gray.shape[::-1], dtype='<f4')
        # Two independent prefixes nominate candidates; geometry verifies the match.
        for row in descriptors[:120]:
            for band, pos in enumerate((0, 16), 4):
                keys.add((band << 20) + (int.from_bytes(row[pos:pos+3].tobytes(), 'big') >> 4))
        detail = xy.astype('<f4').tobytes() + descriptors.tobytes()
    else:
        detail = b''
    return struct.pack('>II', width, height) + thumb.tobytes() + detail, keys


def visual_match(first, second):
    import cv2
    import numpy as np
    def unpack(blob):
        width, height = struct.unpack_from('>II', blob)
        thumb = np.frombuffer(blob, 'uint8', 1024, 8).astype('float32')
        count = (len(blob) - 1032) // 40
        points = np.frombuffer(blob, '<f4', count * 2, 1032).reshape(-1, 2)
        desc = np.frombuffer(blob, 'uint8', offset=1032 + count * 8).reshape(-1, 32)
        return width / height, thumb, points, desc
    ar, a, ap, ad = unpack(first)
    br, b, bp, bd = unpack(second)
    if 0.96 < ar / br < 1.04 and min(a.std(), b.std()) > 5:
        a -= a.mean()
        b -= b.mean()
        if (a @ b) / (np.linalg.norm(a) * np.linalg.norm(b)) >= .985:
            return 'Similar overall image'
    if min(len(ad), len(bd)) < 10:
        return None
    matches = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(ad, bd, k=2)
    good = sorted((m for m, n in matches if m.distance < .76 * n.distance), key=lambda m: m.distance)
    # A repeating texture can otherwise send several points to the same destination.
    unique = {m.trainIdx: m for m in reversed(good)}
    if len(unique) < 10:
        return None
    source = np.float32([ap[m.queryIdx] for m in unique.values()])
    target = np.float32([bp[m.trainIdx] for m in unique.values()])
    matrix, mask = cv2.estimateAffine2D(source, target, ransacReprojThreshold=.015)
    if matrix is None:
        return None
    selected = mask.ravel().astype(bool)
    if selected.sum() < max(10, len(unique) * .55):
        return None
    coverage = [cv2.contourArea(cv2.convexHull(p[selected])) for p in (source, target)]
    if min(coverage) >= .025 and max(coverage) >= .12:
        return 'Matching details across part of the image'
    return None


def index_visual(db, iid, value, keys):
    # Indexed postings avoid testing every possible pair in the library.
    slots = ','.join('?' for _ in keys)
    candidates = db.execute(f"""
        SELECT id FROM visual_keys WHERE bucket IN ({slots}) AND id<>?
        GROUP BY id ORDER BY COUNT(*) DESC,id LIMIT 100""", (*keys, iid)).fetchall()
    db.execute('DELETE FROM visual_pairs WHERE a=? OR b=?', (iid, iid))
    for other, in candidates:
        row = db.execute("SELECT value FROM items WHERE feature='versions' AND id=?", (other,)).fetchone()
        reason = visual_match(value, row[0]) if row else None
        if reason:
            db.execute('INSERT INTO visual_pairs VALUES(?,?,?)', (*sorted((iid, other)), reason))
    db.execute('DELETE FROM visual_keys WHERE id=?', (iid,))
    db.executemany('INSERT INTO visual_keys VALUES(?,?)', ((bucket, iid) for bucket in keys))


def comparison_preview(path, size=(180, 140)):
    try:
        image = oriented_image(path)
        image.thumbnail(size)
        out = io.BytesIO()
        image.convert('RGB').save(out, format='JPEG', quality=75)
        return base64.b64encode(out.getvalue()).decode()
    except (ValueError, OSError):
        return ''


def version_results(db, cat, offset):
    results = []
    previews = {}
    for a, b, reason in db.execute('SELECT a,b,reason FROM visual_pairs ORDER BY a,b'):
        pair = []
        for iid in (a, b):
            if cat.locations.get(str(iid), '') is None:
                break
            row = db.execute("SELECT path,stamp,substr(value,1,8) FROM items WHERE feature='versions' AND id=?", (iid,)).fetchone()
            if not row:
                break
            try:
                photo = cat.photo(iid)
            except ValueError:
                break
            if photo['path'] != row[0]:
                break
            width, height = struct.unpack('>II', row[2])
            pair.append(dict(id=iid,path=row[0],stamp=row[1],width=width,height=height,
                             tags=photo['tags'],rating=photo['rating'],reason=reason))
        if len(pair) == 2:
            if offset:
                offset -= 1
            else:
                for item in pair:
                    path = item['path']
                    if path not in previews:
                        previews[path] = comparison_preview(path)
                    item['preview'] = previews[path]
                results.append(pair)
                if len(results) == 10:
                    break
    return results


def unit_vector(value):
    import numpy as np
    v = np.asarray(value, dtype='float32').reshape(-1)
    return v / max(np.linalg.norm(v), 1e-12)


def face_encoder(root):
    import cv2
    import numpy as np
    detector = cv2.FaceDetectorYN.create(str(root / ADV_MODELS['people'][0][2]), '', (320, 320))
    recognizer = cv2.FaceRecognizerSF.create(str(root / ADV_MODELS['people'][1][2]), '')
    def faces(img):
        img.thumbnail((1400, 1400))
        frame = cv2.cvtColor(np.asarray(img), cv2.COLOR_RGBA2BGR)
        detector.setInputSize(img.size)
        found = detector.detect(frame)[1]
        for face in ([] if found is None else found):
            aligned = recognizer.alignCrop(frame, face)
            preview = cv2.imencode('.jpg', aligned)[1].tobytes()
            yield hashlib.sha256(preview).hexdigest(), unit_vector(recognizer.feature(aligned)).tobytes(), preview
    return faces


def clip_session(root, kind):
    import onnxruntime as ort
    ort.disable_telemetry_events()
    return ort.InferenceSession(str(root / (kind + '_model_quantized.onnx')), providers=['CPUExecutionProvider'])


def clip_image(session, img):
    import numpy as np
    from PIL import Image, ImageOps
    rgb = ImageOps.fit(img.convert('RGB'), (224, 224), method=Image.Resampling.BICUBIC)
    x = np.asarray(rgb, dtype='float32') / 255
    x = (x - [0.48145466,0.4578275,0.40821073]) / [0.26862954,0.26130258,0.27577711]
    return unit_vector(session.run(['image_embeds'], {'pixel_values': x.transpose(2,0,1)[None].astype('float32')})[0]).tobytes()


def clip_text(root, text):
    import numpy as np
    from tokenizers import Tokenizer
    tok = Tokenizer.from_file(str(root / 'tokenizer.json'))
    tok.enable_truncation(max_length=77)
    ids = np.array([tok.encode(text).ids], dtype='int64')
    session = clip_session(root, 'text')
    args = {i.name: ids if i.name == 'input_ids' else np.ones_like(ids) for i in session.get_inputs()}
    return unit_vector(session.run(['text_embeds'], args)[0])


def adv_stamp(path):
    st = os.stat(path)
    return f'{st.st_size}:{st.st_mtime_ns}'


def scan_rows(cat):
    # Release the catalog read lock between pages so a background scan can coexist with review.
    last = 0
    end = cat.conn.execute('SELECT COALESCE(MAX(id),0) FROM visible_images').fetchone()[0]
    while last < end:
        page = cat.conn.execute("""SELECT i.id,i.name,a.relativePath,a.albumRoot AS rootId
            FROM visible_images i JOIN Albums a ON i.album=a.id WHERE i.id>? AND i.id<=? ORDER BY i.id LIMIT 256""",(last,end)).fetchall()
        if not page:
            break
        yield from page
        last = page[-1]['id']


def store_faces(db, iid, found):
    db.execute('DELETE FROM faces WHERE id=?', (iid,))
    db.executemany('INSERT INTO faces VALUES (?,?,?,?)', [(iid,*face) for face in found])


def index_one_photo(db, cat, root, req):
    iid = req['id']
    path = cat.path(cat.photo(iid), require=True)
    if req['catalog'] != cat.key or path != req['path']:
        raise ValueError('Photo moved or collection changed. Reopen Identify people.')
    stamp = adv_stamp(path)
    cached = db.execute("SELECT path,stamp FROM items WHERE feature='people' AND id=?", (iid,)).fetchone()
    if cached != (path, stamp):
        found = list(face_encoder(root)(oriented_image(path)))
        db.execute('BEGIN IMMEDIATE')
        if adv_stamp(path) != stamp:
            raise ValueError('Photo changed during detection. Try again.')
        db.execute("""INSERT INTO items(feature,id,path,stamp,generation) VALUES ('people',?,?,?,'single')
            ON CONFLICT(feature,id) DO UPDATE SET path=excluded.path,stamp=excluded.stamp""", (iid,path,stamp))
        store_faces(db, iid, found)
        db.commit()
    return stamp


def scan_advanced(db, cat, feature, root):
    if feature == 'versions':
        try:
            import cv2
            cv2.setNumThreads(1)
        except ImportError as exc:
            raise ValueError('Open Coherence Photo settings → Advanced and choose Repair beside Duplicate wizard to install support for edited versions.') from exc
    rows = scan_rows(cat)
    total = cat.conn.execute('SELECT COUNT(*) FROM visible_images').fetchone()[0]
    faces = face_encoder(root) if feature == 'people' else None
    model = clip_session(root, 'vision') if feature == 'semantic' else None
    count = errors = reused = 0
    generation = uuid.uuid4().hex
    for row in rows:
        iid = row['id']
        if cat.locations.get(str(iid), '') is None: continue
        count += 1
        try:
            path = cat.path(row, require=True)
            stamp = adv_stamp(path)
            cached = db.execute('SELECT stamp,path FROM items WHERE feature=? AND id=?',(feature,iid)).fetchone()
            if cached == (stamp,path):
                reused += 1
                db.execute('UPDATE items SET generation=? WHERE feature=? AND id=?',(generation,feature,iid))
            else:
                img = oriented_image(path, exact=feature == 'duplicates')
                value = pixel_digest(img) if feature == 'duplicates' else clip_image(model,img) if model else None
                if feature == 'versions':
                    value, keys = visual_signature(img)
                found = list(faces(img)) if faces else []
                if adv_stamp(path) != stamp: raise ValueError('Changed during scan')
                db.execute('INSERT OR REPLACE INTO items VALUES (?,?,?,?,?,?)',(feature,iid,path,stamp,value,generation))
                if feature == 'versions':
                    index_visual(db, iid, value, keys)
                if faces:
                    store_faces(db, iid, found)
                db.commit()
        except (OSError, ValueError, RuntimeError, IndexError) as error:
            errors += 1
            db.execute('DELETE FROM items WHERE feature=? AND id=?',(feature,iid))
        if count % 25 == 0:
            db.commit()
            print('PW_PROGRESS '+json.dumps(dict(processed=count,total=total,errors=errors)),file=sys.stderr,flush=True)
    db.execute('DELETE FROM items WHERE feature=? AND generation<>? AND name_in_scope(path)',(feature,generation))
    if feature == 'versions':
        db.execute("DELETE FROM visual_keys WHERE id NOT IN (SELECT id FROM items WHERE feature='versions')")
        db.execute("DELETE FROM visual_pairs WHERE a NOT IN (SELECT id FROM items WHERE feature='versions') OR b NOT IN (SELECT id FROM items WHERE feature='versions')")
    db.execute("DELETE FROM faces WHERE id NOT IN (SELECT id FROM items WHERE feature='people')")
    return dict(processed=count,reused=reused,errors=errors)


def confirm_faces(db, cat, iid, keys, name, batch, reviewed=None):
    return confirm_photo_names(db, cat, iid, dict.fromkeys(keys, name), batch, reviewed)


def confirm_photo_names(db, cat, iid, names, batch, reviewed=None):
    if any(not name or any(c in name for c in '/|,\r\n') for name in names.values()):
        raise ValueError('Enter a single person name.')
    if not cat.settings.get('writesEnabled'):
        raise ValueError('Enable metadata writing to save confirmed People tags.')
    path = cat.path(cat.photo(iid), require=True)
    indexed = db.execute("SELECT path,stamp FROM items WHERE feature='people' AND id=?", (iid,)).fetchone()
    if indexed != (path, adv_stamp(path)) or reviewed is not None and reviewed[0] != path:
        raise ValueError('Photo changed. Rescan before confirming these faces.')
    available = dict(db.execute("""SELECT faces.key,labels.name FROM faces LEFT JOIN labels USING(id,key)
        WHERE faces.id=? AND NOT EXISTS (SELECT 1 FROM skipped_faces s WHERE s.id=faces.id AND s.key=faces.key)""", (iid,)))
    if not names or any(key not in available or available[key] not in (None, name) for key, name in names.items()):
        raise ValueError('Face was removed, skipped or assigned another name. Reopen the review.')
    if all(available[key] == name for key, name in names.items()):
        return
    if reviewed is not None:
        rejected = set(db.execute('SELECT key,name FROM face_exclusions WHERE id=?',(iid,)))
        if rejected.intersection(names.items()):
            raise ValueError('A selected face was excluded for this person. Reopen the review.')
    if reviewed is not None and reviewed != indexed:
        raise ValueError('Photo changed. Reopen the review.')
    patch = {'addTags': ['People/' + name for name in sorted(set(names.values()))]}
    if cat.settings.get('deferTags'):
        cat.queue_tags([iid], patch)
    else:
        cat.write(iid, patch, batch)
    db.executemany('INSERT OR REPLACE INTO labels VALUES (?,?,?)', [(iid,key,name) for key,name in names.items()])
    db.execute("UPDATE items SET stamp=? WHERE feature='people' AND id=?", (adv_stamp(path),iid))


def apply_face_batch(db, cat, req):
    if req['catalog'] != cat.key:
        raise ValueError('Collection changed. Reopen the review.')
    if not cat.settings.get('writesEnabled'):
        raise ValueError('Enable metadata writing to save confirmed People tags.')
    name = req['name'].strip()
    if not db.execute('SELECT 1 FROM labels WHERE name=? LIMIT 1',(name,)).fetchone():
        raise ValueError('Confirm an example of this person first.')
    by_photo = {}
    for item in req['faces']:
        by_photo.setdefault(item['id'], []).append(item)
    saved, errors = [], []
    batch = uuid.uuid4().hex
    processed = failed_faces = 0
    for iid, items in by_photo.items():
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                first = items[0]
                confirm_faces(db,cat,iid,{item['key'] for item in items},name,batch,(first['path'],first['stamp']))
            saved.append(iid)
        except (ValueError, OSError, RuntimeError, sqlite3.Error) as error:
            errors.append(dict(id=iid,message=str(error)))
            failed_faces += len(items)
        processed += len(items)
        print('PW_PROGRESS '+json.dumps(dict(processed=processed,total=len(req['faces']),errors=failed_faces)),file=sys.stderr,flush=True)
    return dict(saved=saved,errors=errors)


def advanced_request(req):
    feature = req['feature']
    if feature not in ADV_PACKAGES: raise ValueError('Unknown advanced feature')
    root = Path(req['dataDir']) / 'advanced'
    if req['action'] == 'advanced-install': return install_advanced(root, feature)
    if req['action'] == 'advanced-status': return (root / (feature+'.ready')).exists()
    if not (root / (feature+'.ready')).exists(): raise ValueError('Set up this tool under Settings → Coherence Photo → Advanced.')
    cat = Catalog(folder_request(req))
    cat.data.mkdir(parents=True,exist_ok=True)
    try:
        if feature == 'duplicates' and req['action'] == 'advanced-review-preview':
            path = cat.path(cat.photo(req['id']), require=True)
            if path != req['path']:
                raise ValueError('Photo moved. Reopen the comparison.')
            return comparison_preview(path, (1400, 1400))
        with closing(sqlite3.connect(cat.data / 'analysis-v1.sqlite', timeout=30)) as db, db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS items(feature TEXT,id INTEGER,path TEXT,stamp TEXT,value,generation TEXT,PRIMARY KEY(feature,id));
                CREATE INDEX IF NOT EXISTS dup_hash ON items(value) WHERE feature='duplicates';
                CREATE TABLE IF NOT EXISTS visual_keys(bucket INTEGER,id INTEGER,PRIMARY KEY(bucket,id)) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS visual_key_photo ON visual_keys(id);
                CREATE TABLE IF NOT EXISTS visual_pairs(a INTEGER,b INTEGER,reason TEXT,PRIMARY KEY(a,b)) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS visual_pair_other ON visual_pairs(b);
                CREATE TABLE IF NOT EXISTS faces(id INTEGER,key TEXT,vector BLOB,preview BLOB);
                CREATE INDEX IF NOT EXISTS faces_photo ON faces(id);
                CREATE TABLE IF NOT EXISTS face_exclusions(id INTEGER,key TEXT,name TEXT,PRIMARY KEY(id,key,name));
                CREATE TABLE IF NOT EXISTS skipped_faces(id INTEGER,key TEXT,PRIMARY KEY(id,key));
                CREATE TABLE IF NOT EXISTS labels(id INTEGER,key TEXT,name TEXT, PRIMARY KEY(id,key));
            ''')
            show_hidden = cat.settings.get('showHiddenPhotos', False)
            db.create_function('name_in_scope', 1, lambda path: visible_photo_name(os.path.basename(path), show_hidden))
            def review_visible(iid, path):
                if not visible_photo_name(os.path.basename(path), show_hidden):
                    return False
                override = cat.locations.get(str(iid), '')
                return override is not None and (not override or visible_photo_name(os.path.basename(override), show_hidden))
            db.create_function('review_visible', 2, review_visible)
            db.execute('CREATE TEMP VIEW review_items AS SELECT * FROM items WHERE review_visible(id,path)')
            action = req['action']
            versions = feature == 'duplicates' and req.get('mode') == 'versions'
            if action == 'advanced-scan': return scan_advanced(db,cat,'versions' if versions else feature,root)
            offset = max(0,int(req.get('offset',0)))
            if versions:
                if action == 'advanced-verify':
                    for item in req['items']:
                        path = cat.path(cat.photo(item['id']), require=True)
                        if path != item['path'] or adv_stamp(path) != item['stamp']:
                            raise ValueError('A reviewed photo changed. Scan and compare the pair again.')
                    return True
                return version_results(db, cat, offset)
            if feature == 'duplicates':
                if action == 'advanced-verify':
                    for item in req['items']:
                        photo = cat.photo(item['id'])
                        path = cat.path(photo, require=True)
                        if path != item['path'] or pixel_digest(oriented_image(path, exact=True)) != req['hash']: raise ValueError('Group changed. Rescan before removing copies.')
                    return True
                groups = db.execute("SELECT value FROM review_items WHERE feature='duplicates' GROUP BY value HAVING COUNT(*)>1 ORDER BY value LIMIT 10 OFFSET ?",(offset,))
                output = []
                for h, in groups:
                    group = []
                    for iid,path in db.execute("SELECT id,path FROM review_items WHERE feature='duplicates' AND value=? ORDER BY path",(h,)):
                        if cat.locations.get(str(iid), '') is None: continue
                        try: photo = cat.photo(iid)
                        except ValueError: continue
                        if photo['path'] == path:
                            group.append(dict(id=iid,path=path,hash=h,width=photo['width'],height=photo['height'],tags=photo['tags'],rating=photo['rating']))
                    if len(group) > 1: output.append(group)
                return output
            import numpy as np
            if feature == 'semantic':
                query = clip_text(root,req['query'])
                import heapq
                scores = ((float(np.frombuffer(v,'float32') @ query),i,p) for i,p,v in db.execute("SELECT id,path,value FROM review_items WHERE feature='semantic'"))
                limit = req['settings'].get('semanticResultLimit', 500)
                if type(limit) is not int or not 1 <= limit <= 10000:
                    raise ValueError('Choose a result limit between 1 and 10,000.')
                return [dict(id=i,path=p,score=s) for s,i,p in heapq.nlargest(limit,scores)]
            single_photo = action == 'advanced-identify-photo'
            if single_photo:
                photo_stamp = index_one_photo(db, cat, root, req)
            if action == 'advanced-confirm-photo':
                if req['catalog'] != cat.key:
                    raise ValueError('Collection changed. Reopen Identify people.')
                db.execute('BEGIN IMMEDIATE')
                confirm_photo_names(db, cat, req['id'], req['names'], uuid.uuid4().hex, (req['path'], req['stamp']))
                return True
            if action == 'advanced-person-names':
                return [name for name, in db.execute('SELECT DISTINCT name FROM labels JOIN faces USING(id,key) ORDER BY name COLLATE NOCASE')]
            if action == 'advanced-face-exclusion':
                if req['catalog'] != cat.key:
                    raise ValueError('Collection changed. Reopen the review.')
                db.execute('BEGIN IMMEDIATE')
                for item in req.get('faces', [req]):
                    iid, key = item['id'], item['key']
                    face = db.execute("SELECT path FROM faces JOIN items USING(id) WHERE feature='people' AND id=? AND key=?", (iid,key)).fetchone()
                    if not face or face[0] != item['path']:
                        raise ValueError('Face changed. Reopen the review.')
                    if req['excluded']:
                        db.execute('INSERT OR IGNORE INTO face_exclusions VALUES (?,?,?)',(iid,key,req['name']))
                    else:
                        db.execute('DELETE FROM face_exclusions WHERE id=? AND key=? AND name=?',(iid,key,req['name']))
                return True
            if action == 'advanced-apply-faces':
                return apply_face_batch(db,cat,req)
            if action == 'advanced-name':
                db.execute('BEGIN IMMEDIATE')
                confirm_faces(db,cat,req['id'],[req['key']],req['name'].strip(),uuid.uuid4().hex)
                return True
            if action == 'advanced-skip':
                face = db.execute("SELECT path,stamp FROM faces JOIN items USING(id) WHERE feature='people' AND key=? AND id=?",(req['key'],req['id'])).fetchone()
                if not face or adv_stamp(face[0]) != face[1]: raise ValueError('Photo changed. Rescan before reviewing this face.')
                db.execute('INSERT OR IGNORE INTO skipped_faces VALUES (?,?)',(req['id'],req['key']))
                return True
            examples = list(db.execute('SELECT DISTINCT name,key,vector FROM labels JOIN faces USING(id,key)'))
            matrix = np.stack([np.frombuffer(e[2],'float32') for e in examples]) if examples else None
            batch_review = action == 'advanced-face-matches'
            batch_size = req['settings'].get('faceReviewBatchSize', 48)
            if type(batch_size) is not int or not 1 <= batch_size <= 500:
                batch_size = 48
            output = []
            after = tuple(req.get('after') or (0, ''))
            total = beyond_cursor = 0
            sql = """SELECT faces.rowid,faces.id,key,vector,path,stamp,name,
                (SELECT json_group_array(e.name) FROM face_exclusions e WHERE e.id=faces.id AND e.key=faces.key)
                FROM faces JOIN review_items USING(id)
                LEFT JOIN labels USING(id,key) WHERE feature='people'
                AND NOT EXISTS (SELECT 1 FROM skipped_faces s WHERE s.id=faces.id AND s.key=faces.key)
                """
            params = []
            if single_photo:
                sql += ' AND faces.id=?'
                params.append(req['id'])
            else:
                sql += ' AND name IS NULL'
            sql += ' ORDER BY faces.id,faces.key'
            if not batch_review and not single_photo:
                sql += ' LIMIT 24 OFFSET ?'
                params.append(offset)
            cursor = db.execute(sql,params)
            threshold = .65 - .003 * float(req.get('fuzz',50))
            chunk_size = max(1, min(256, 65536 // max(1, len(examples))))
            while rows := cursor.fetchmany(chunk_size):
                scores = None
                if matrix is not None:
                    vectors = np.stack([np.frombuffer(r[3],'float32') for r in rows])
                    scores = np.einsum('ik,jk->ij',vectors,matrix)
                for index,(rowid,iid,key,_,path,stamp,confirmed,excluded) in enumerate(rows):
                    guess = ''
                    if scores is not None:
                        row_scores = scores[index]
                        if excluded != '[]':
                            names = set(json.loads(excluded))
                            row_scores[[i for i, example in enumerate(examples) if example[0] in names]] = -np.inf
                        best = int(np.argmax(row_scores))
                        if row_scores[best] >= threshold: guess = examples[best][0]
                    if batch_review:
                        if guess != req['name'] or cat.locations.get(str(iid), '') is None:
                            continue
                        total += 1
                        if (iid,key) <= after: continue
                        beyond_cursor += 1
                        if len(output) == batch_size or req.get('countOnly'): continue
                    preview, = db.execute('SELECT preview FROM faces WHERE rowid=?',(rowid,)).fetchone()
                    output.append(dict(id=iid,key=key,path=path,stamp=stamp,preview=base64.b64encode(preview).decode(),guess=guess,confirmed=confirmed))
            if single_photo:
                return dict(faces=output, stamp=photo_stamp)
            if batch_review:
                return dict(catalog=cat.key,faces=output,more=beyond_cursor>batch_size,total=total)
            return output
    finally: cat.conn.close()
