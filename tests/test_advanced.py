from contextlib import closing
import importlib.util
import sqlite3
import tempfile
import unittest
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
