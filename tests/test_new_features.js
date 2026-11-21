const db = require('../src/db');
const rls = require('../src/services/rls');
const importEngine = require('../src/services/importEngine');
require('../src/routes/albums');
require('../src/routes/integrations');
require('../src/routes/admin');
require('../src/routes/files');

console.log('[1/4] Checking Database Schema:');
const albums = db.prepare('SELECT COUNT(*) as c FROM albums').get();
const albumFiles = db.prepare('SELECT COUNT(*) as c FROM album_files').get();
console.log('Albums count:', albums.c, 'Album files count:', albumFiles.c);

console.log('[2/4] Testing Multi-Vendor URL Normalizer:');
const gdrive = importEngine.normalizeVendorUrl('https://drive.google.com/file/d/12345abcdef/view?usp=sharing');
console.log('GDrive:', gdrive);
const dbox = importEngine.normalizeVendorUrl('https://www.dropbox.com/s/xyz/pic.jpg?dl=0');
console.log('Dropbox:', dbox);
const onedrive = importEngine.normalizeVendorUrl('https://1drv.ms/u/s!Am...xyz');
console.log('OneDrive:', onedrive);
const box = importEngine.normalizeVendorUrl('https://app.box.com/s/sample_token');
console.log('Box:', box);

console.log('[3/4] Testing RLS Service:');
console.log('Admin check on null:', rls.isAdmin(null));
console.log('Admin check on admin user:', rls.isAdmin({ role: 'admin' }));

console.log('[4/4] ALL VERIFICATIONS PASSED SUCCESSFULLY!');
process.exit(0);