from test_bridge import bridge, fixture
from pathlib import Path
from contextlib import closing
import json, sqlite3, tempfile, unittest
from unittest.mock import patch


class LocalLibrary(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.settings = fixture(self.home, count=2)
        self.root = self.home / 'Collection'
        self.data = self.home / 'plugin-data'

    def call(self, action, **kwargs):
        return bridge.dispatch(dict(action=action, settings=self.settings, dataDir=str(self.data), **kwargs))

    def test_offline_browse_no_walk_and_tag_drafts(self):
        self.root.rename(self.home / 'Detached')
        self.settings.update(deferTags=True, writesEnabled=True)
        with patch.object(bridge.os, 'walk', side_effect=AssertionError):
            cat = self.call('catalog')
            self.assertFalse(cat['roots'][0]['online'])
            self.assertEqual(cat['count'], 2)
            self.call('queue-tags', ids=[1], patch={'addTags':['Offline']})
            self.assertEqual(self.call('query', filters={'tag':'Offline'})['photos'][0]['id'], 1)
            with self.assertRaisesRegex(ValueError,'offline'):
                self.call('write', ids=[1], patch={'rating':3}, batch='test')
        (self.home/'Detached').rename(self.root)
        self.assertTrue(self.call('probe')['online'])
        self.assertIn(1,self.call('catalog')['tagDrafts'])

    def test_wrong_volume_and_no_implicit_scan(self):
        self.settings['volumeIds'] = {str(self.root):'another-disk'}
        self.assertFalse(self.call('probe')['online'])
        with self.assertRaisesRegex(ValueError, 'offline'):
            self.call('scan')
        self.settings['photoFolder'] = str(self.home)
        with self.assertRaisesRegex(ValueError,'No local catalog'):
            self.call('catalog')

    def test_partial_refresh_and_rename(self):
        from fixture import png
        d = self.root / 'New'
        d.mkdir()
        png(d/'third.png', 32, 32)
        self.assertEqual(self.call('scan',scanFolder=str(d))['count'],3)
        target = self.root / 'Renamed'
        self.call('rename-external',source=str(d),target=str(target))
        self.assertEqual(len(self.call('query',filters={'folderAbsolute':str(target)})['photos']),1)
        (target/'third.png').unlink()
        self.assertEqual(self.call('scan',scanFolder=str(target))['count'],2)
        with self.assertRaisesRegex(ValueError,'inside'):
            self.call('scan',scanFolder=str(self.home))

    def test_migrated_id_and_failed_walk(self):
        key = 'b'*24
        with closing(sqlite3.connect(self.settings['databasePath'])) as db, db:
            db.execute("INSERT INTO Settings VALUES ('CoherenceCatalogId',?)",(key,))
        self.assertEqual(self.call('catalog')['key'],key)
        def broken(*args,**kw):
            kw['onerror'](OSError('read interrupted'))
        with patch.object(bridge.os,'walk',broken), self.assertRaises(OSError):
            self.call('scan')
        self.assertEqual(self.call('catalog')['count'],2)

    def test_manually_offline_does_not_touch_original(self):
        self.settings['workOffline'] = True
        self.assertEqual(self.call('catalog')['count'], 2)
        with self.assertRaisesRegex(ValueError,'Work offline'):
            self.call('scan')

    def test_manual_refresh_is_scoped_and_survives_disconnect(self):
        from fixture import png
        d = self.root / 'New'
        d.mkdir()
        png(d/'one.png', 32, 32)
        with patch.object(bridge,'check_source',side_effect=[self.root, self.root, ValueError('offline')]):
            with self.assertRaisesRegex(ValueError,'offline'):
                self.call('scan',scanFolder=str(d))
        original_ids = [photo['id'] for photo in self.call('query', filters={})['photos']]
        self.assertTrue({1,2}.issubset(original_ids))
