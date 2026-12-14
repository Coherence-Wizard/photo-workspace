import io
import json
from contextlib import closing, redirect_stderr
import importlib.util
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from fixture import fixture

src = Path(__file__).parents[1] / 'src'
spec = importlib.util.spec_from_file_location('advanced_bridge_test',src/'bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
exec((src/'advanced.py').read_text(),bridge.__dict__)


class AdvancedTests(unittest.TestCase):
    def test_setup_status_needs_no_photo_folder_or_models(self):
        with tempfile.TemporaryDirectory() as directory:
            req = dict(action='advanced-status',feature='people',dataDir=directory,settings={})
            self.assertFalse(bridge.dispatch(req))
            req['action'] = 'advanced-results'
            with self.assertRaisesRegex(ValueError,'Set up'):
                bridge.dispatch(req)

    def test_identify_one_photo_and_save_reviewed_names(self):
        try:
            import numpy as np
            from PIL import Image
            bridge.exiftool_path('')
        except (ImportError, ValueError):
            self.skipTest('Photo analysis and metadata helpers required')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = fixture(root, count=2)
            settings['writeMode'] = 'embedded'
            req = dict(settings=settings, dataDir=str(root/'plugin-data'), feature='people')
            marker = root/'plugin-data/advanced/people.ready'
            marker.parent.mkdir(); marker.touch()
            cat = bridge.Catalog(bridge.folder_request(req))
            with closing(cat.conn):
                path = cat.photo(1)['path']
                other = Path(cat.photo(2)['path'])
                target = dict(id=1,path=path,catalog=cat.key)
            def run(action, **args):
                return bridge.dispatch(dict(req, action=action, **{**target, **args}))
            vectors = [np.array(row,'float32').tobytes() for row in ([1,0],[0,1],[-1,0])]
            found = [(key, vec, b'preview') for key,vec in zip('abc',vectors)]
            original = Path(path).read_bytes()
            untouched = other.read_bytes()
            with patch.object(bridge, 'face_encoder', return_value=lambda img: found) as detector:
                first = run('advanced-identify-photo')
                cached = run('advanced-identify-photo')
                self.assertEqual(cached, first)
                detector.assert_called_once()
                self.assertEqual([f['key'] for f in first['faces']], list('abc'))
                self.assertEqual(Path(path).read_bytes(), original)
                with self.assertRaisesRegex(ValueError, 'Photo moved'):
                    run('advanced-identify-photo', path=str(other))
                with self.assertRaisesRegex(ValueError, 'Photo changed'):
                    run('advanced-confirm-photo', names={'a':'Alex'}, stamp='stale')
                run('advanced-confirm-photo', names={'a':'Alex','b':'Blair'}, stamp=first['stamp'])
                reviewed = run('advanced-identify-photo')['faces']
                self.assertEqual([f['confirmed'] for f in reviewed], ['Alex','Blair',None])
                tags = bridge.exif(bridge.exiftool_path(''), ['-s3','-XMP-lr:HierarchicalSubject',path])
                self.assertIn('People|Alex', tags)
                self.assertIn('People|Blair', tags)
                self.assertEqual(other.read_bytes(), untouched)
                second = run('advanced-identify-photo', id=2, path=str(other))['faces']
                self.assertEqual([f['guess'] for f in second], ['Alex','Blair',''])

    def test_duplicate_results_preserve_ids_tags_and_ratings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            req = dict(action='advanced-results',feature='duplicates',dataDir=str(root/'plugin-data'),settings=fixture(root,count=3))
            cat = bridge.Catalog(bridge.folder_request(req))
            cat.data.mkdir(parents=True,exist_ok=True)
            marker = Path(req['dataDir'])/'advanced/duplicates.ready'
            marker.parent.mkdir(); marker.touch()
            self.assertEqual(bridge.dispatch(req),[])
            with closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                for iid, pixels in [(1,'one'),(2,'one'),(3,'other')]:
                    db.execute('INSERT INTO items VALUES(?,?,?,?,?,?)',('duplicates',iid,cat.photo(iid)['path'],'stamp',pixels,'test'))
            group, = bridge.dispatch(req)
            self.assertEqual([item['id'] for item in group],[1,2])
            self.assertNotEqual(group[0]['rating'],group[1]['rating'])
            self.assertNotEqual(group[0]['tags'],group[1]['tags'])
            cat.conn.close()

    def test_visual_versions_scan_review_and_invalidation(self):
        try:
            import cv2
            from PIL import Image, ImageDraw, ImageEnhance
        except ImportError:
            self.skipTest('Optional visual comparison dependencies unavailable')
        import random
        def patterned(seed):
            rng = random.Random(seed)
            img = Image.new('RGB', (700, 460), 'navy')
            draw = ImageDraw.Draw(img)
            for _ in range(220):
                x, y = rng.randrange(680), rng.randrange(440)
                color = tuple(rng.randrange(256) for _ in range(3))
                draw.ellipse((x, y, x+rng.randrange(8,60), y+rng.randrange(8,45)), fill=color)
            return img
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            options = fixture(root, count=5)
            folder = Path(options['photoFolder'])
            original = patterned(9)
            edited = original.crop((135, 50, 625, 390)).resize((380, 265))
            variants = [original, original.resize((310,204)), ImageEnhance.Brightness(edited).enhance(1.2),
                        ImageEnhance.Color(original).enhance(.25), patterned(19)]
            files = sorted(folder.glob('*.png'))
            for file, img in zip(files, variants):
                img.save(file)
            req = dict(feature='duplicates',mode='versions',dataDir=str(root/'plugin-data'),settings=options)
            marker = Path(req['dataDir'])/'advanced/duplicates.ready'
            marker.parent.mkdir(); marker.touch()
            def scan():
                return bridge.dispatch(dict(req,action='advanced-scan'))
            def results():
                return bridge.dispatch(dict(req,action='advanced-results'))
            self.assertEqual(scan()['errors'], 0)
            pairs = {tuple(i['id'] for i in pair):pair for pair in results()}
            for key in [(1,2),(1,3),(1,4)]:
                self.assertIn(key,pairs)
            self.assertFalse(any(5 in key for key in pairs))
            pair = pairs[1,3]
            self.assertTrue(all(i['preview'] and i['width'] and i['stamp'] for i in pair))
            verify = dict(req,action='advanced-verify',items=pair)
            self.assertTrue(bridge.dispatch(verify))
            self.assertEqual(scan()['reused'],5)
            patterned(58).save(files[2])
            with self.assertRaisesRegex(ValueError,'changed'):
                bridge.dispatch(verify)
            self.assertEqual(scan()['reused'],4)
            self.assertFalse(any(3 in [i['id'] for i in p] for p in results()))

    def test_analysis_converts_gray_profile_and_falls_back_for_unusable_profiles(self):
        try:
            from PIL import Image, ImageCms
        except ImportError:
            self.skipTest('Optional Pillow dependency unavailable')
        import struct
        # Minimal grayscale display profile with a D50 white point and linear tone curve.
        wtpt = b'XYZ ' + bytes(4) + struct.pack('>3i', 63190, 65536, 54061)
        curve = b'curv' + bytes(4) + struct.pack('>IH', 1, 256) + bytes(2)
        header = bytearray(128)
        header[8:12] = bytes([2, 16, 0, 0])
        header[12:24] = b'mntrGRAYXYZ '
        header[36:40] = b'acsp'
        header[68:80] = wtpt[8:]
        tags = struct.pack('>I4sII4sII', 2, b'wtpt', 156, len(wtpt), b'kTRC', 176, len(curve))
        header[:4] = struct.pack('>I', 156 + len(wtpt) + len(curve))
        profile = bytes(header) + tags + wtpt + curve
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'gray.png'
            image = Image.new('LA', (4, 4), (128, 91))
            image.save(path, icc_profile=profile)
            pixel = bridge.oriented_image(path).getpixel((0, 0))
            self.assertGreater(pixel[0], 165)  # Linear gray becomes brighter in sRGB.
            self.assertEqual(pixel[3], 91)
            for invalid in (b'damaged profile', ImageCms.ImageCmsProfile(ImageCms.createProfile('LAB')).tobytes()):
                image.save(path, icc_profile=invalid)
                self.assertEqual(bridge.oriented_image(path).getpixel((0, 0)), (128,128,128,91))
                self.assertEqual(bridge.oriented_image(path, exact=True).info['icc_profile'], invalid)

    def test_skip_is_per_face_and_persists_without_writing_metadata(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest('Optional people dependencies unavailable')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = fixture(root, count=2)
            settings['writesEnabled'] = False
            req = dict(feature='people',settings=settings,dataDir=str(root/'plugin-data'))
            marker = Path(req['dataDir'])/'advanced/people.ready'
            marker.parent.mkdir(); marker.touch()
            results = lambda: bridge.dispatch(dict(req,action='advanced-results'))
            self.assertEqual(results(), [])
            cat = bridge.Catalog(bridge.folder_request(req))
            with closing(cat.conn), closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                for iid in (1,2):
                    path = cat.photo(iid)['path']
                    db.execute('INSERT INTO items VALUES(?,?,?,?,?,?)',('people',iid,path,bridge.adv_stamp(path),None,'one'))
                    for key in ('a','b'):
                        db.execute('INSERT INTO faces VALUES(?,?,?,?)',(iid,key,np.ones(4,'float32').tobytes(),b'preview'))
            before = Path(path).read_bytes()
            skip = dict(req,action='advanced-skip',id=2,key='a')
            self.assertTrue(bridge.dispatch(skip))
            self.assertTrue(bridge.dispatch(skip))
            self.assertEqual([(r['id'],r['key']) for r in results()],[(1,'a'),(1,'b'),(2,'b')])
            self.assertEqual(before, Path(path).read_bytes())

    def test_semantic_result_limit_preserves_closest_first_across_grid_pages(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest('Optional semantic dependencies unavailable')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = fixture(root, count=0)
            req = dict(action='advanced-results', feature='semantic', query='test', settings=settings,
                       dataDir=str(root/'plugin-data'))
            marker = Path(req['dataDir'])/'advanced/semantic.ready'
            marker.parent.mkdir()
            marker.touch()
            photos = [(i, f'{i}.png') for i in range(1, 1101)]
            with closing(sqlite3.connect(settings['databasePath'])) as index, index:
                index.executemany('INSERT INTO Images VALUES (?,1,?,1,1,123)', photos)
            cat = bridge.Catalog(bridge.folder_request(req))
            with closing(cat.conn), patch.object(bridge, 'clip_text', return_value=bridge.unit_vector([1, 0])):
                self.assertEqual(bridge.dispatch(req), [])
                with closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                    db.executemany('INSERT INTO items VALUES(?,?,?,?,?,?)', (
                        ('semantic', i, str((root/'Collection'/name).resolve()), 'stamp',
                         bridge.unit_vector([i, 1000]).tobytes(), 'test') for i, name in photos))
                for limit in (None, 100, 1000, 10000):
                    if limit:
                        settings['semanticResultLimit'] = limit
                    hits = bridge.dispatch(req)
                    count = min(limit or 500, len(photos))
                    self.assertEqual([h['id'] for h in hits], list(range(1100, 1100-count, -1)))
                scope = dict(catalog=cat.key, query='test', hits=hits)
                if hasattr(cat.conn, 'setlimit'):
                    cat.conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
                page = cat.query(dict(semantic=scope, offset=960, limit=120))
                self.assertEqual([r['id'] for r in page['photos']], list(range(140, 20, -1)))
                self.assertTrue(page['hasMore'])

    def test_semantic_grid_keeps_rank_and_collection_boundaries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            req = dict(settings=fixture(root,count=4),dataDir=str(root/'plugin-data'))
            cat = bridge.Catalog(bridge.folder_request(req))
            with closing(cat.conn):
                hits = [dict(id=i,path=cat.photo(i)['path']) for i in (3,1,4)]
                scope = dict(catalog=cat.key,query='test',hits=hits)
                def ids(**options):
                    return [p['id'] for p in cat.query(dict(semantic=scope,**options))['photos']]
                self.assertEqual(ids(),[3,1,4])
                self.assertEqual(ids(offset=1,limit=1),[1])
                self.assertEqual(ids(sort='name',ascending=True),[1,3,4])
                hits[0]['path'] = 'old/path'
                self.assertEqual(ids(),[1,4])
                scope['catalog'] = 'another collection'
                self.assertEqual(ids(),[])
                scope.update(catalog=cat.key,hits=[])
                self.assertEqual(ids(),[])

    def test_face_batch_uses_learned_names_and_only_tags_checked_faces(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest('Optional people dependencies unavailable')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            req = dict(feature='people',settings=fixture(root,count=6),dataDir=str(root/'plugin-data'))
            req['settings']['writeMode'] = 'embedded'
            marker = Path(req['dataDir'])/'advanced/people.ready'
            marker.parent.mkdir(); marker.touch()
            def run(action, **args):
                return bridge.dispatch(dict(req,action=action,**args))
            self.assertEqual(run('advanced-person-names'), [])
            cat = bridge.Catalog(bridge.folder_request(req))
            with closing(cat.conn), closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                paths = {i:Path(cat.photo(i)['path']) for i in range(1,7)}
                for i, path in paths.items():
                    db.execute('INSERT INTO items VALUES(?,?,?,?,?,?)',('people',i,str(path),bridge.adv_stamp(path),None,'test'))
                    for key in (['a','b'] if i==3 else ['a']):
                        vector = [0,1] if i==2 else [.8,.6] if i==4 else [1,0]
                        db.execute('INSERT INTO faces VALUES(?,?,?,?)',(i,key,np.array(vector,'float32').tobytes(),b'face'))
                db.executemany('INSERT INTO labels VALUES(?,?,?)',[(1,'a','Alex'),(2,'a','Blair')])
                db.execute("INSERT INTO skipped_faces VALUES(6,'a')")
            self.assertEqual(run('advanced-person-names'), ['Alex','Blair'])
            page = run('advanced-face-matches',name='Alex',fuzz=50)
            faces = page['faces']
            self.assertEqual([(f['id'],f['key']) for f in faces],[(3,'a'),(3,'b'),(4,'a'),(5,'a')])
            self.assertEqual(run('advanced-face-matches',name='Blair')['faces'],[])
            # Range changes include distinct faces in one photo and roll back together on a stale endpoint.
            def range_change(items, excluded):
                return run('advanced-face-exclusion', name='Alex', faces=items, excluded=excluded, catalog=page['catalog'])
            with self.assertRaisesRegex(ValueError, 'Face changed'):
                range_change([faces[0], dict(faces[1], path='moved')], True)
            self.assertEqual(run('advanced-face-matches', name='Alex')['total'], 4)
            range_change(faces[:3], True)
            self.assertEqual(run('advanced-face-matches', name='Alex')['total'], 1)
            range_change(faces[:3], False)
            self.assertEqual(run('advanced-face-matches', name='Alex')['total'], 4)
            # Cached dot-prefixed previews disappear from both review surfaces without rescanning.
            with closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                db.execute("UPDATE items SET path=? WHERE feature='people' AND id=3", (str(paths[3].with_name('.face.png')),))
            self.assertEqual(run('advanced-face-matches',name='Alex')['total'], 2)
            self.assertNotIn(3, [f['id'] for f in run('advanced-results')])
            req['settings']['showHiddenPhotos'] = True
            self.assertEqual(run('advanced-face-matches',name='Alex')['total'], 4)
            with closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                db.execute("UPDATE items SET path=? WHERE feature='people' AND id=3", (str(paths[3]),))
            req['settings']['showHiddenPhotos'] = False
            # File 3 has two selected faces; file 4 stays unchecked; file 5 changes on disk.
            original = paths[4].read_bytes()
            paths[5].touch()
            changed = paths[5].read_bytes()
            subset = [f for f in faces if f['id'] != 4]
            with redirect_stderr(io.StringIO()) as events:
                reply = run('advanced-apply-faces',name='Alex',faces=subset,catalog=page['catalog'])
            progress = [json.loads(line.removeprefix('PW_PROGRESS ')) for line in events.getvalue().splitlines()
                        if line.startswith('PW_PROGRESS ')]
            self.assertEqual(progress, [dict(processed=2,total=3,errors=0), dict(processed=3,total=3,errors=1)])
            self.assertEqual(reply['saved'],[3])
            self.assertEqual([e['id'] for e in reply['errors']],[5])
            exif = bridge.exif(bridge.exiftool_path(''),['-s3','-XMP-digiKam:TagsList',str(paths[3])])
            self.assertIn('People/Alex',exif)
            self.assertEqual(paths[4].read_bytes(),original)
            self.assertEqual(paths[5].read_bytes(),changed)
            self.assertEqual([f['id'] for f in run('advanced-face-matches',name='Alex')['faces']],[4,5])
            self.assertEqual(run('advanced-apply-faces',name='Alex',faces=faces[:2],catalog=page['catalog'])['errors'],[])

            # Rejection applies to one person, survives separate requests, and permits a second-best name.
            face = faces[2]
            decision = dict(catalog=page['catalog'],id=face['id'],key=face['key'],path=face['path'])
            def exclude(name, excluded):
                return run('advanced-face-exclusion',name=name,excluded=excluded,**decision)
            req['settings']['writesEnabled'] = False
            self.assertTrue(exclude('Alex',True))
            self.assertTrue(exclude('Alex',True))
            self.assertNotIn(4,[f['id'] for f in run('advanced-face-matches',name='Alex')['faces']])
            self.assertEqual([f['id'] for f in run('advanced-face-matches',name='Blair')['faces']],[4])
            def guess():
                return next(f['guess'] for f in run('advanced-results') if f['id']==4)
            self.assertEqual(guess(),'Blair')
            exclude('Blair',True)
            self.assertEqual(guess(),'')
            exclude('Alex',False)
            self.assertEqual(guess(),'Alex')
            self.assertEqual(paths[4].read_bytes(),original)

            # The count includes every pending matching face even on later pages.
            with closing(sqlite3.connect(cat.data/'analysis-v1.sqlite')) as db, db:
                v = np.array([1,0], 'float32').tobytes()
                db.executemany('INSERT INTO faces VALUES(?,?,?,?)', [(4,str(n),v,b'face') for n in range(50)])
            page = run('advanced-face-matches',name='Alex')
            self.assertEqual((page['total'],len(page['faces']),page['more']), (52,48,True))
            last = page['faces'][-1]
            following = run('advanced-face-matches',name='Alex',after=[last['id'],last['key']])
            self.assertEqual((following['total'],len(following['faces']),following['more']), (52,4,False))
            self.assertEqual(run('advanced-face-matches',name='Blair')['total'],0)
            exclude('Alex',True)
            self.assertEqual(run('advanced-face-matches',name='Alex',countOnly=True)['total'],51)

            for size, expected in [(1, 1), (13, 13), (51, 51), (500, 51), (0, 48)]:
                req['settings']['faceReviewBatchSize'] = size
                page = run('advanced-face-matches',name='Alex')
                self.assertEqual((page['total'],len(page['faces']),page['more']), (51,expected,expected<51))
                if expected < 51:
                    last = page['faces'][-1]
                    more = run('advanced-face-matches',name='Alex',after=[last['id'],last['key']])
                    self.assertEqual(len(more['faces']), min(expected,51-expected))
                    self.assertNotIn(last['key'],[f['key'] for f in more['faces'] if f['id']==last['id']])

            # Confirmation trains recognition now, but the keyword can be written later.
            req['settings'].update(deferTags=True, writesEnabled=True)
            run('advanced-name', id=4, key='1', name='Alex')
            self.assertEqual(paths[4].read_bytes(), original)
            self.assertIn('People/Alex', run('catalog')['tagDrafts'][4])
