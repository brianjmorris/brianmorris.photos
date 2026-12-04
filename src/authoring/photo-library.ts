import type { PhotoDraftSelection } from '../catalogue/repository.ts';
import { CollectionRepository } from '../catalogue/collections.ts';
import type { CatalogueDatabase } from '../catalogue/d1.ts';
import { invalid } from '../catalogue/model.ts';
import { PhotoPublication } from './photo-publication.ts';
import type { DraftPhotoBucket } from './photo-attachments.ts';

export async function savePhotoLibrarySelection(
  db: CatalogueDatabase,
  input: { photos?: string[]; collection?: string; tag?: string },
) {
  const photos = input.photos ?? [];
  if (!photos.length || (!input.collection && !input.tag))
    invalid('Select photographs and at least one tag or collection.');
  const selection = photos.map((value): PhotoDraftSelection => {
    const match = /^([A-Za-z0-9_-]{1,80}):([1-9]\d*)$/.exec(value);
    if (!match) invalid('Select valid photo drafts.');
    return { photoId: match[1], expectedRevision: Number(match[2]) };
  });
  const repository = new CollectionRepository(db);
  await repository.assignPhotos(
    selection,
    input.collection ? [input.collection] : [],
    input.tag ? [input.tag] : [],
  );
  return selection.length;
}

export async function withdrawDashboardPhoto(
  db: CatalogueDatabase,
  bucket: DraftPhotoBucket,
  fields: Record<string, string>,
) {
  const { photoId, requestId, version, revision, baseVersion } = fields;
  if (
    !photoId ||
    !requestId ||
    !/^\d+$/.test(baseVersion) ||
    !/^\d+$/.test(revision) ||
    (version !== '' && !/^\d+$/.test(version))
  )
    invalid('Supply the photo and its current publication.');
  return new PhotoPublication(db, bucket).withdraw(
    photoId,
    requestId,
    Number(baseVersion),
    {
      revision: Number(revision),
      version: version ? Number(version) : null,
    },
  );
}
