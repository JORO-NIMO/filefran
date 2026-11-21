const db = require('../db');

/**
 * Row-Level Security (RLS) & Multi-Tenant Isolation Enforcement Service
 * Guarantees that tenants can strictly only access, modify, and delete their own assets.
 */
class RowLevelSecurity {
  /**
   * Check if user is an administrator
   */
  isAdmin(user) {
    if (!user) return false;
    return user.role === 'admin' || user.role === 'superadmin';
  }

  /**
   * Retrieve a file with strict tenant boundary checks
   */
  getFile(fileId, user, { allowPublicAlbum = false } = {}) {
    if (!fileId) return null;
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) return null;

    // 1. Owner always has full access
    if (user && file.user_id === user.id) {
      return file;
    }

    // 2. Administrators have supervisory access
    if (this.isAdmin(user)) {
      return file;
    }

    // 3. Check if file is part of a public album
    if (allowPublicAlbum) {
      const publicAlbum = db.prepare(`
        SELECT a.id FROM albums a
        JOIN album_files af ON af.album_id = a.id
        WHERE af.file_id = ? AND a.is_public = 1
        LIMIT 1
      `).get(fileId);

      if (publicAlbum) return file;
    }

    // Access denied by RLS policy
    return null;
  }

  /**
   * Assert file ownership or throw a 403 / 404 forbidden error
   */
  assertFileOwner(fileId, user) {
    if (!user) {
      const err = new Error('Authentication required.');
      err.status = 401;
      throw err;
    }
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) {
      const err = new Error('File not found.');
      err.status = 404;
      throw err;
    }
    if (file.user_id !== user.id && !this.isAdmin(user)) {
      const err = new Error('Access denied: You do not have permission to access or modify this asset.');
      err.status = 403;
      throw err;
    }
    return file;
  }

  /**
   * Retrieve an album with strict tenant boundary checks
   */
  getAlbum(albumId, user, { allowPublic = true } = {}) {
    if (!albumId) return null;
    const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
    if (!album) return null;

    // 1. Owner
    if (user && album.user_id === user.id) {
      return album;
    }

    // 2. Admin
    if (this.isAdmin(user)) {
      return album;
    }

    // 3. Public album check
    if (allowPublic && album.is_public === 1) {
      return album;
    }

    return null;
  }

  /**
   * Assert album modification permission (strictly owner or superadmin)
   */
  assertAlbumOwner(albumId, user) {
    if (!user) {
      const err = new Error('Authentication required.');
      err.status = 401;
      throw err;
    }
    const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
    if (!album) {
      const err = new Error('Album not found.');
      err.status = 404;
      throw err;
    }
    if (album.user_id !== user.id && !this.isAdmin(user)) {
      const err = new Error('Access denied: You do not have permission to manage this album.');
      err.status = 403;
      throw err;
    }
    return album;
  }

  /**
   * Ensure that an array of file IDs all strictly belong to the specified user
   * Prevents IDOR attacks where a tenant attempts to attach another user's files to their album
   */
  assertAllFilesOwnedByUser(fileIds, userId) {
    if (!Array.isArray(fileIds) || fileIds.length === 0) return true;

    const placeholders = fileIds.map(() => '?').join(',');
    const ownedFiles = db.prepare(`
      SELECT id FROM files WHERE user_id = ? AND id IN (${placeholders})
    `).all(userId, ...fileIds);

    if (ownedFiles.length !== fileIds.length) {
      const ownedIds = new Set(ownedFiles.map(f => f.id));
      const unowned = fileIds.filter(id => !ownedIds.has(id));
      const err = new Error(`Access denied: One or more assets (${unowned.slice(0, 3).join(', ')}) do not belong to your account.`);
      err.status = 403;
      throw err;
    }
    return true;
  }
}

module.exports = new RowLevelSecurity();