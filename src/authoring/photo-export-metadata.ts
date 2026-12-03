import { CatalogueError } from '../catalogue/model.ts';
import type { CatalogueRepository } from '../catalogue/repository.ts';
import type { ExportMetadataFields } from '../photo-review/derivative-metadata.ts';
import { formatOffset } from '../photo-review/jpeg-date-tags.ts';

export async function readPhotoExportMetadata(
  catalogue: CatalogueRepository,
  photoId: string,
): Promise<ExportMetadataFields> {
  const draft = await catalogue.getPhotoDraft(photoId);
  if (!draft) throw new CatalogueError('not_found', 'Photo draft unavailable.');
  const metadata = draft.metadata;
  const publicLocation = metadata?.publicLocation;
  const places =
    publicLocation &&
    publicLocation.visibility !== 'none' &&
    publicLocation.place
      ? await catalogue.getPhotoDraftPlace(photoId, 'public', draft.revision)
      : [];
  const name = (kind: string) =>
    places.find((place) => place.kind === kind)?.name ?? '';
  const capture = metadata?.capture;
  const clock = capture?.localTime
    ? `T${capture.localTime}${capture.subseconds ? `.${capture.subseconds}` : ''}${formatOffset(capture.offsetMinutes)}`
    : '';

  return {
    creators: metadata?.rights.creators.join('\n') ?? '',
    credit: metadata?.rights.creditLine ?? '',
    copyrightOwners: metadata?.rights.copyrightOwners.join('\n') ?? '',
    copyrightNotice: metadata?.rights.copyrightNotice ?? '',
    // The default draft title may be derived from a local filename.
    title: '',
    caption: metadata?.caption ?? '',
    keywords: metadata?.keywords.join('\n') ?? '',
    place:
      places.find((place) => place.kind === 'site' || place.kind === 'area')
        ?.name ?? '',
    city: name('city'),
    region: name('region'),
    country: name('country'),
    captureDate: capture?.localDate ? capture.localDate + clock : '',
  };
}
