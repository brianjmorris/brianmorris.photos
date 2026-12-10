import { useEffect, useId, useRef, useState } from 'react';
import { cleanTagName, normalizeTagName } from '../../catalogue/model.ts';
import type { MetadataReviewPhoto } from '../../catalogue/photo-metadata-review.ts';
import {
  photoDraftUrl,
  request,
  ReviewRequestError,
} from '../../photo-review/requests.ts';
import './PhotoMetadataReview.css';

type FieldKey = 'caption' | 'location';
const fields: { key: FieldKey; label: string }[] = [
  { key: 'caption', label: 'Caption' },
  { key: 'location', label: 'Gallery location' },
];

interface FieldEdit {
  value: string;
  fromSuggestion: boolean;
  cleared: boolean;
}

interface TagTile {
  id?: string;
  name: string;
  source: 'existing' | 'suggested' | 'new';
  state: 'included' | 'offered' | 'removed';
}

interface PhotoEdit {
  fields?: Partial<Record<FieldKey, FieldEdit>>;
  tags?: TagTile[];
}

function provenance(existing: string, suggested: string, edit: FieldEdit) {
  const value = edit.value.trim();
  if (!value) return null;
  if (value === existing.trim()) return 'Existing, unmodified';
  if (value === suggested.trim()) return 'Suggested';
  if (edit.cleared || (!existing.trim() && !edit.fromSuggestion)) return 'New';
  return edit.fromSuggestion ? 'Modified suggestion' : 'Modified from previous';
}

function initialTags(photo: MetadataReviewPhoto) {
  const tags = new Map<string, TagTile>();
  for (const { id, name } of photo.tags)
    tags.set(normalizeTagName(name), {
      id,
      name,
      source: 'existing',
      state: 'included',
    });
  for (const name of photo.suggested?.tags ?? []) {
    const key = normalizeTagName(name);
    if (!tags.has(key))
      tags.set(key, { name, source: 'suggested', state: 'offered' });
  }
  return [...tags.values()];
}

function changes(photo: MetadataReviewPhoto, edit?: PhotoEdit) {
  const caption = edit?.fields?.caption?.value.trim();
  const location = edit?.fields?.location?.value.trim();
  const selected = edit?.tags?.filter(({ state }) => state === 'included');
  const ids = selected?.flatMap(({ id }) => (id ? [id] : [])) ?? [];
  const names = selected?.filter(({ id }) => !id).map(({ name }) => name) ?? [];
  return {
    ...(caption !== undefined && caption !== photo.current.caption.trim()
      ? { caption }
      : {}),
    ...(location !== undefined && location !== photo.current.location.trim()
      ? { location }
      : {}),
    ...(selected &&
    (names.length ||
      ids.length !== photo.tags.length ||
      photo.tags.some(({ id }) => !ids.includes(id)))
      ? { tags: { ids, names } }
      : {}),
  };
}

function TagEditor({
  tags,
  onChange,
}: {
  tags: TagTile[];
  onChange: (tags: TagTile[]) => void;
}) {
  const inputId = useId();
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  function add() {
    try {
      const name = cleanTagName(input);
      const key = normalizeTagName(name);
      const match = tags.findIndex((tag) => normalizeTagName(tag.name) === key);
      if (match < 0)
        onChange([...tags, { name, source: 'new', state: 'included' }]);
      else
        onChange(
          tags.map((tag, index) =>
            index === match ? { ...tag, state: 'included' } : tag,
          ),
        );
      setInput('');
      setError('');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Enter a valid tag name.',
      );
    }
  }
  return (
    <div className="metadata-tags">
      <ul aria-label="Review tags">
        {tags.map((tag, index) => {
          const included = tag.state === 'included';
          const label =
            tag.state === 'removed'
              ? 'Removed'
              : tag.state === 'offered'
                ? 'Suggested'
                : tag.source === 'existing'
                  ? 'Existing'
                  : tag.source === 'suggested'
                    ? 'Suggested · Added'
                    : 'New';
          return (
            <li key={normalizeTagName(tag.name)}>
              <button
                type="button"
                className="metadata-tag"
                data-source={tag.source}
                data-state={tag.state}
                aria-label={`${tag.name}, ${label}. ${included ? 'Remove tag' : 'Add tag'}`}
                onClick={() =>
                  onChange(
                    tags.map((item, i) =>
                      i === index
                        ? { ...item, state: included ? 'removed' : 'included' }
                        : item,
                    ),
                  )
                }
              >
                <span>{tag.name}</span>
                <small>{label}</small>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="metadata-tag-entry">
        <label className="metadata-sr-only" htmlFor={inputId}>
          New tag
        </label>
        <input
          id={inputId}
          type="text"
          value={input}
          placeholder="New tag"
          maxLength={120}
          onChange={(event) => {
            setInput(event.currentTarget.value);
            setError('');
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (input.trim()) add();
            }
          }}
        />
        <button type="button" disabled={!input.trim()} onClick={add}>
          Add tag
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export default function PhotoMetadataReview({
  photos,
}: {
  photos: MetadataReviewPhoto[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [selection, setSelection] = useState<MetadataReviewPhoto[]>([]);
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState<Record<string, PhotoEdit>>({});
  const [updated, setUpdated] = useState<Record<string, MetadataReviewPhoto>>(
    {},
  );
  const [feedback, setFeedback] = useState<
    Record<
      string,
      {
        message: string;
        error?: boolean;
        conflict?: boolean;
      }
    >
  >({});
  const [working, setWorking] = useState(false);
  const [saved, setSaved] = useState(false);
  const selected = selection[index];
  const photo = selected && (updated[selected.id] ?? selected);
  const edit = photo ? edits[photo.id] : undefined;
  const pending = photo ? changes(photo, edit) : {};
  const result = photo ? feedback[photo.id] : undefined;
  const hasExamples = selection.some(({ suggested }) => !!suggested);

  async function updatePhoto(photo: MetadataReviewPhoto, reload = false) {
    const endpoint = photoDraftUrl(photo.id) + '/metadata';
    setWorking(true);
    try {
      const current = await request<
        Omit<MetadataReviewPhoto, 'thumbnail' | 'suggested'>
      >(
        endpoint,
        reload
          ? undefined
          : {
              expectedRevision: photo.revision,
              ...changes(photo, edits[photo.id]),
            },
      );
      const next = { ...photo, ...current };
      setUpdated((all) => ({ ...all, [photo.id]: next }));
      setEdits((all) => {
        const previous = all[photo.id];
        if (!reload || !previous) return { ...all, [photo.id]: {} };
        const fields = Object.fromEntries(
          Object.entries(previous.fields ?? {}).filter(
            ([key, field]) =>
              field.value.trim() !== photo.current[key as FieldKey].trim(),
          ),
        );
        const removed = new Set(
          previous.tags
            ?.filter(({ state, id }) => id && state === 'removed')
            .map(({ id }) => id),
        );
        const additions =
          previous.tags?.filter(
            ({ state, id }) => !id && state === 'included',
          ) ?? [];
        const tags = initialTags(next).map((tag): TagTile => {
          if (tag.id && removed.has(tag.id))
            return { ...tag, state: 'removed' };
          return additions.some(
            ({ name }) => normalizeTagName(name) === normalizeTagName(tag.name),
          )
            ? { ...tag, state: 'included' }
            : tag;
        });
        for (const addition of additions)
          if (
            !tags.some(
              ({ name }) =>
                normalizeTagName(name) === normalizeTagName(addition.name),
            )
          )
            tags.push(addition);
        return { ...all, [photo.id]: { fields, tags } };
      });
      if (!reload) setSaved(true);
      setFeedback((all) => ({
        ...all,
        [photo.id]: {
          message: reload
            ? 'Saved values reloaded. Review your edits before saving.'
            : 'Changes saved.',
        },
      }));
    } catch (cause) {
      const conflict =
        cause instanceof ReviewRequestError && cause.status === 409;
      setFeedback((all) => ({
        ...all,
        [photo.id]: {
          message: conflict
            ? 'This photo changed. Reload saved values to keep reviewing your edits.'
            : cause instanceof Error
              ? cause.message
              : 'Changes could not be saved. Try again.',
          error: true,
          conflict: conflict || (reload && all[photo.id]?.conflict),
        },
      }));
    } finally {
      setWorking(false);
    }
  }

  function refreshLibrary() {
    if (
      saved &&
      !photos.some(
        (item) =>
          Object.keys(changes(updated[item.id] ?? item, edits[item.id])).length,
      )
    )
      location.reload();
  }

  function changeField(
    photo: MetadataReviewPhoto,
    key: FieldKey,
    value: string,
  ) {
    const existing = photo.current[key].trim();
    const suggested = photo.suggested?.[key].trim() ?? '';
    setEdits((current) => {
      const previous = current[photo.id]?.fields?.[key];
      const text = value.trim();
      const fromSuggestion =
        text && text === existing
          ? false
          : Boolean(text && text === suggested) ||
            previous?.fromSuggestion === true;
      return {
        ...current,
        [photo.id]: {
          ...current[photo.id],
          fields: {
            ...current[photo.id]?.fields,
            [key]: {
              value,
              fromSuggestion,
              cleared: previous?.cleared === true || !text,
            },
          },
        },
      };
    });
  }

  useEffect(() => {
    function readSelection() {
      const checked = document.querySelectorAll<HTMLInputElement>(
        'input[form="library-bulk"][name="photos"]:checked',
      );
      const selected = new Set(
        Array.from(checked, (input) => input.value.split(':')[0]),
      );
      setSelection(photos.filter(({ id }) => selected.has(id)));
    }
    document.addEventListener('photo-library-selection', readSelection);
    readSelection();
    return () =>
      document.removeEventListener('photo-library-selection', readSelection);
  }, [photos]);

  return (
    <>
      <button
        type="button"
        className="metadata-review-open"
        aria-haspopup="dialog"
        disabled={!selection.length}
        onClick={() => {
          setIndex(0);
          dialog.current?.showModal();
        }}
      >
        Review Metadata
      </button>
      <dialog
        ref={dialog}
        className="metadata-review"
        aria-labelledby={titleId}
        onCancel={(event) => {
          if (working) event.preventDefault();
        }}
        onClose={refreshLibrary}
      >
        <header>
          <h2 id={titleId}>Review Metadata</h2>
          <p>Save edits for this photo. Use Publish to update the gallery.</p>
          <p>Manage embedded JPEG metadata in the photo editor.</p>
          {hasExamples && (
            <p>Sample suggestions are shown for preview photos.</p>
          )}
        </header>
        {photo && (
          <>
            <div className="metadata-review-photo">
              {photo.thumbnail && (
                <img src={photo.thumbnail} alt="" width="96" height="72" />
              )}
              <div>
                <h3>{photo.title}</h3>
                <p role="status">
                  Photo {index + 1} of {selection.length}
                </p>
              </div>
            </div>
            <fieldset disabled={working}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Review value</th>
                    {hasExamples && <th scope="col">Sample suggestion</th>}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">Tags</th>
                    <td colSpan={hasExamples ? 2 : 1}>
                      <TagEditor
                        key={photo.id}
                        tags={edit?.tags ?? initialTags(photo)}
                        onChange={(tags) =>
                          setEdits((current) => ({
                            ...current,
                            [photo.id]: { ...current[photo.id], tags },
                          }))
                        }
                      />
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Collections</th>
                    <td colSpan={hasExamples ? 2 : 1}>
                      {photo.current.collections.join(', ') || 'None'}
                    </td>
                  </tr>
                  {fields.map(({ key, label }) => {
                    const existing = photo.current[key];
                    const suggested = photo.suggested?.[key] ?? '';
                    const field = edit?.fields?.[key] ?? {
                      value: existing,
                      fromSuggestion: false,
                      cleared: false,
                    };
                    const origin = provenance(existing, suggested, field);
                    return (
                      <tr key={key} data-field={key}>
                        <th scope="row">{label}</th>
                        <td>
                          <textarea
                            aria-label={label}
                            value={field.value}
                            rows={key === 'caption' ? 3 : 2}
                            maxLength={key === 'caption' ? 10000 : 200}
                            onChange={(event) =>
                              changeField(photo, key, event.currentTarget.value)
                            }
                          />
                          {origin && (
                            <small
                              className="metadata-provenance"
                              role="status"
                            >
                              {origin}
                            </small>
                          )}
                          {field.value !== existing && (
                            <>
                              <p className="metadata-saved-value">
                                Saved value: {existing || 'Empty'}
                              </p>
                              <button
                                className="metadata-field-action"
                                type="button"
                                onClick={() =>
                                  changeField(photo, key, existing)
                                }
                              >
                                Restore existing
                              </button>
                            </>
                          )}
                        </td>
                        {hasExamples && (
                          <td>
                            {suggested ? (
                              <>
                                <p className="metadata-suggested-value">
                                  {suggested}
                                </p>
                                <small className="metadata-provenance">
                                  Suggested
                                </small>
                                <button
                                  type="button"
                                  className="metadata-field-action"
                                  disabled={field.value === suggested}
                                  onClick={() =>
                                    changeField(photo, key, suggested)
                                  }
                                >
                                  Use suggestion
                                </button>
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </fieldset>
            {result && (
              <p role={result.error ? 'alert' : 'status'}>{result.message}</p>
            )}
          </>
        )}
        <footer>
          <button
            type="button"
            disabled={working || index === 0}
            onClick={() => setIndex(index - 1)}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={working || index + 1 >= selection.length}
            onClick={() => setIndex(index + 1)}
          >
            Next
          </button>
          {photo && result?.conflict && (
            <button
              type="button"
              disabled={working}
              onClick={() => void updatePhoto(photo, true)}
            >
              Reload saved values
            </button>
          )}
          {photo && (
            <button
              type="button"
              disabled={
                working || !!result?.conflict || !Object.keys(pending).length
              }
              onClick={() => void updatePhoto(photo)}
            >
              {working ? 'Working…' : 'Save changes'}
            </button>
          )}
          <button
            type="button"
            disabled={working}
            onClick={() => dialog.current?.close()}
          >
            Close
          </button>
        </footer>
      </dialog>
    </>
  );
}
