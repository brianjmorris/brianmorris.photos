import type { CatalogueDatabase } from './d1.ts';
import type { createExportMetadata } from '../photo-review/derivative-metadata.ts';

export const photoPublicationPath = (id: string) =>
  `/photos/${encodeURIComponent(id)}`;

export interface PublicationVariant {
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  encodedSha256: string;
}

export interface PublicationTag {
  id: string;
  revision: number;
  name: string;
  becomesPublic: boolean;
  notes: string;
  aliases: string[];
}

export interface PhotoPublicationSnapshot {
  photoId: string;
  revision: number;
  firstPublishedAt: number;
  metadata: ReturnType<typeof createExportMetadata>['recipe']['fields'];
  altText: string;
  tags: PublicationTag[];
  variants: PublicationVariant[];
}

export interface GalleryText {
  caption: string | null;
  location: string | null;
}

export function applyGalleryText(
  metadata: PhotoPublicationSnapshot['metadata'],
  gallery?: GalleryText | null,
): PhotoPublicationSnapshot['metadata'] {
  return {
    ...metadata,
    caption: gallery?.caption ?? metadata.caption,
    ...(gallery?.location == null
      ? {}
      : { place: gallery.location, city: '', region: '', country: '' }),
  };
}

export function publicationAssetKey(
  id: string,
  version: number,
  sha256: string,
) {
  return `published-jpegs/${id}/${version}/${sha256}.jpg`;
}

export function publicationAssetPath(
  id: string,
  version: number,
  sha256: string,
) {
  return `${photoPublicationPath(id)}/image/${version}/${sha256}`;
}

export function ownerPhotoAssetPath(
  id: string,
  version: number,
  digest: string,
) {
  return `/api/owner/photos/${encodeURIComponent(id)}/publication/${version}/${digest}`;
}

export async function readLivePhoto(db: CatalogueDatabase, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return null;
  const row = await db
    .prepare(
      `SELECT a.version AS catalogue_version,l.version,p.first_published_at,
    json_extract(j.plan_json,'$.snapshot') AS snapshot
    FROM catalogue_live_photos l
    JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=l.photo_id
    JOIN published_photos p ON p.photo_id=l.photo_id AND p.photo_revision=json_extract(j.plan_json,'$.snapshot.revision')
    CROSS JOIN catalogue_active_release a WHERE l.photo_id=? AND a.singleton=1`,
    )
    .bind(id)
    .first<{ catalogue_version: number; version: number; snapshot: string }>();
  return row
    ? {
        version: row.version,
        catalogueVersion: row.catalogue_version,
        snapshot: JSON.parse(row.snapshot) as PhotoPublicationSnapshot,
      }
    : null;
}

export async function readLivePhotoAsset(
  db: CatalogueDatabase,
  id: string,
  version: number,
  digest: string,
) {
  if (
    !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return null;
  // Only the currently selected publication for this photo may serve objects.
  return db
    .prepare(
      `SELECT json_extract(asset.value,'$.bytes') AS bytes,
    coalesce(json_extract(j.plan_json,'$.assetVersion'),l.version) AS asset_version FROM catalogue_live_photos l
    JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=l.photo_id
    JOIN published_photos p ON p.photo_id=l.photo_id AND p.photo_revision=json_extract(j.plan_json,'$.snapshot.revision')
    JOIN json_each(j.plan_json,'$.snapshot.variants') asset
    WHERE l.photo_id=? AND l.version=? AND json_extract(asset.value,'$.sha256')=?`,
    )
    .bind(id, version, digest)
    .first<{ bytes: number; asset_version: number }>();
}

export async function listLivePhotos(db: CatalogueDatabase, after = '') {
  return (
    await db
      .prepare(
        `SELECT p.photo_id AS id,p.photo_revision AS revision,l.version,
    json_extract(j.plan_json,'$.snapshot.metadata.title') AS title
    FROM published_photos p LEFT JOIN catalogue_live_photos l ON l.photo_id=p.photo_id
    LEFT JOIN catalogue_photo_release_jobs j ON j.version=l.version
    WHERE p.photo_id>? ORDER BY p.photo_id LIMIT 25`,
      )
      .bind(after)
      .all<{
        id: string;
        revision: number;
        version: number | null;
        title: string | null;
      }>()
  ).results;
}

export function publicationHeaders() {
  return {
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    'Cloudflare-CDN-Cache-Control': 'no-store',
  };
}
